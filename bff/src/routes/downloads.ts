import type { FastifyInstance } from 'fastify';
import { junkPagesFor } from '../lib/junkPages';
import { storedJoins } from '../lib/spreadMeasure';
import { marksFor } from '../lib/spreadMarks';
import { z } from 'zod';
import { one, q } from '../lib/db';
import { content } from '../lib/backend';
import { viewCtxFor, type ViewCtx } from '../lib/visibility';
import { authenticate, userIdOf, roleOf } from '../lib/auth';

type DownloadSeries = Awaited<ReturnType<typeof content.offlineSeries>>[number];

function seriesMetadata(series: DownloadSeries, ctx: ViewCtx) {
  const { author, status, summary, genres, publisher, ageRating } = series.metadata;
  return {
    author, status, summary, genres, publisher, ageRating,
    adult: series.adult, adultConfigured: series.adultConfigured, adultHiding: ctx.hideAdultLibraries,
  };
}

export default async function downloadRoutes(app: FastifyInstance) {
  app.addHook('preHandler', authenticate);
  // Same shape as catalog.ts: resolve the viewer once, and let the handlers read it. Without this the
  // manifest reached the raw Komga client, which is not the backend anyone runs -- see below.
  app.addHook('preHandler', async (req) => {
    // Save the server's default browsing policy, never the current tab's temporary reveal.
    (req as any).viewCtx = await viewCtxFor(userIdOf(req), roleOf(req), { hideAdult: true });
  });

  const vc = (req: any): ViewCtx => req.viewCtx as ViewCtx;

  // Refresh local metadata, including copies saved before the manifest carried these fields.
  // Missing and inaccessible IDs have the same result. No server-side download record is required.
  app.post('/api/downloads/series-metadata', async (req, reply) => {
    const body = z.object({ seriesIds: z.array(z.string().min(1).max(128)).min(1).max(100) }).safeParse(req.body);
    if (!body.success) return reply.code(400).send({ error: 'invalid_series_ids' });
    const ctx = vc(req);
    const rows = await content.offlineSeries(ctx, [...new Set(body.data.seriesIds)]);
    return { series: rows.map(row => ({ seriesId: row.id, ...seriesMetadata(row, ctx) })) };
  });

  // Everything the service worker needs to fetch + store a chapter for offline reading.
  //
  // This called the raw Komga HTTP client (`lib/komga`) rather than the configured backend, and had done
  // since the first commit. In owned mode -- the default, and what every self-hosted install runs -- there
  // is no Komga to call, so every request threw, hit the catch, and returned 404. Offline downloads have
  // been unavailable for the entire life of the project; `web/lib/downloads.ts` asks for this manifest
  // first and gives up when it 404s.
  //
  // Going through `content` also means the manifest is subject to the same visibility rule as everything
  // else, which the old call had no notion of: it resolved a book id with no viewer at all.
  app.get('/api/books/:id/download-manifest', async (req, reply) => {
    const { id } = req.params as { id: string };
    let book: any;
    try {
      book = await content.book(vc(req), id);
    } catch {
      book = null;
    }
    if (!book) return reply.code(404).send({ error: 'not_found' });
    // Gone, not missing: the row is a tombstone (lib/chapterCleanup.ts) and there are no pages to fetch.
    // 410 rather than an empty manifest, so the client can say why instead of saving a zero-page chapter.
    if (book.pruned) return reply.code(410).send({ error: 'pruned', message: 'This chapter\'s file was deleted from the server; there are no pages to download.' });
    const [pages, readProgress, [series]] = await Promise.all([
      content.bookPages(vc(req), id),
      // A backend book can carry a shared Komga account's progress. Only copy this viewer's own row.
      one<{ page: number; completed: boolean; lastModified: Date }>(
        'SELECT page, completed, updated_at AS "lastModified" FROM read_progress WHERE user_id = $1 AND book_id = $2',
        [userIdOf(req), id],
      ),
      book.seriesId ? content.offlineSeries(vc(req), [book.seriesId]).catch(() => []) : [],
    ]);
    const readingDirection = series?.metadata?.readingDirection ?? 'WEBTOON';
    const numberSort = book.metadata?.numberSort ?? book.number;

    // ⚠️ The junk flags ride along with the download. Without this a downloaded chapter reads differently
    // from the same chapter online -- the reader consults its offline copy BEFORE any server call, so the
    // flag simply would not be there. That is exactly how this was found: the browser suite downloads
    // chapters early on, and every later reader check was quietly taking the offline path.
    const junk = await junkPagesFor(id).catch(() => new Set<number>());
    // #229: the spreads already found ride along for the same reason, so a downloaded chapter joins them offline as it
    // does online. Read only: a download never queues a measure, which is the reader's to ask for (?spreads=1).
    const joins = await storedJoins(id, (pages ?? []).length).catch(() => new Map<number, 'rtl' | 'ltr'>());
    // v0.89.0 (#262): and this account's own marks on them (lib/spreadMarks.ts), which the offline reader applies over the
    // joins as the online one does. The manifest is per account already: it is fetched by the account that saves it.
    const marks = await marksFor(userIdOf(req), id, (pages ?? []).length).catch(() => new Map<number, 'join' | 'split'>());

    let totalBytes = 0;
    const mapped = (pages ?? []).map((p: any) => {
      totalBytes += p.sizeBytes ?? 0;
      return {
        number: p.number,
        url: `/img/books/${encodeURIComponent(id)}/page/${p.number}${p.contentVersion ? `?cv=${p.contentVersion}` : ''}`,
        width: p.width ?? null,
        height: p.height ?? null,
        bytes: p.sizeBytes ?? null,
        mediaType: p.mediaType ?? null,
        junk: p.junk || junk.has(p.number) || undefined,
        removed: p.removed || undefined,
        restorable: p.removed ? !!p.restorable : undefined,
        contentVersion: p.contentVersion,
        // A placeholder page of a partial chapter (lib/partial.ts), marked by bookPages. Copied for the same
        // reason as `junk`: the offline reader never asks the server, so the caption has to travel with the
        // download. The placeholder's bytes download like any page.
        missing: p.missing || undefined,
        join: joins.get(p.number),
        mark: marks.get(p.number),
      };
    });

    return {
      bookId: id,
      seriesId: book.seriesId,
      seriesTitle: book.seriesTitle ?? series?.metadata?.title ?? '',
      seriesMetadata: series ? seriesMetadata(series, vc(req)) : undefined,
      title: book.metadata?.title ?? book.name,
      numberSort: Number.isFinite(numberSort) ? numberSort : undefined,
      scanlator: book.scanlator ?? undefined,
      releaseDate: book.metadata?.releaseDate ?? undefined,
      chapterTitle: book.chapterName ?? undefined,
      number: book.metadata?.number ?? book.number,
      readProgress: readProgress ?? undefined,
      pageCount: mapped.length,
      readingDirection,
      mediaType: book.media?.mediaType ?? null,
      coverUrl: `/img/books/${encodeURIComponent(id)}/thumb`,
      totalBytes,
      pages: mapped,
    };
  });

  app.get('/api/downloads', async (req) => {
    const uid = userIdOf(req);
    const deviceId = (req.query as Record<string, string>).deviceId;
    const rows = deviceId
      ? await q('SELECT book_id, series_id, device_id, status, page_count, bytes, created_at, completed_at FROM offline_downloads WHERE user_id = $1 AND device_id = $2 ORDER BY created_at DESC', [uid, deviceId])
      : await q('SELECT book_id, series_id, device_id, status, page_count, bytes, created_at, completed_at FROM offline_downloads WHERE user_id = $1 ORDER BY created_at DESC', [uid]);
    return { content: rows };
  });

  app.post('/api/downloads', async (req) => {
    const uid = userIdOf(req);
    const b = z
      .object({
        bookId: z.string().min(1),
        seriesId: z.string().min(1),
        deviceId: z.string().min(1).max(128),
        status: z.enum(['pending', 'downloading', 'complete', 'error']).default('pending'),
        pageCount: z.number().int().optional(),
        bytes: z.number().int().optional(),
      })
      .parse(req.body);
    await q(
      `INSERT INTO offline_downloads (user_id, book_id, series_id, device_id, status, page_count, bytes, completed_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7, CASE WHEN $5 = 'complete' THEN now() ELSE NULL END)
       ON CONFLICT (user_id, book_id, device_id)
       DO UPDATE SET status = EXCLUDED.status,
                     page_count = COALESCE(EXCLUDED.page_count, offline_downloads.page_count),
                     bytes = COALESCE(EXCLUDED.bytes, offline_downloads.bytes),
                     completed_at = CASE WHEN EXCLUDED.status = 'complete' THEN now() ELSE offline_downloads.completed_at END`,
      [uid, b.bookId, b.seriesId, b.deviceId, b.status, b.pageCount ?? null, b.bytes ?? null],
    );
    return { ok: true };
  });

  app.delete('/api/downloads/:bookId', async (req) => {
    const uid = userIdOf(req);
    const { bookId } = req.params as { bookId: string };
    const deviceId = (req.query as Record<string, string>).deviceId;
    if (deviceId) {
      await q('DELETE FROM offline_downloads WHERE user_id = $1 AND book_id = $2 AND device_id = $3', [uid, bookId, deviceId]);
    } else {
      await q('DELETE FROM offline_downloads WHERE user_id = $1 AND book_id = $2', [uid, bookId]);
    }
    return { ok: true };
  });
}

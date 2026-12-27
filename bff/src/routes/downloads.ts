import type { FastifyInstance, FastifyReply } from 'fastify';
import { junkPagesFor } from '../lib/junkPages';
import { storedJoins } from '../lib/spreadMeasure';
import { marksFor } from '../lib/spreadMarks';
import { z } from 'zod';
import { one, q } from '../lib/db';
import { content } from '../lib/backend';
import { viewCtxFor, type ViewCtx } from '../lib/visibility';
import { authenticate, userIdOf, roleOf, REFRESH_COOKIE, validateRefreshToken, withoutCredential } from '../lib/auth';

import { issueTransferGrant, readTransferGrant, chapterStream } from '../lib/offlineTransfer';
import { offlinePageReader } from './images';
import { clientZone } from '../lib/clientAddr';

type DownloadSeries = Awaited<ReturnType<typeof content.offlineSeries>>[number];

function seriesMetadata(series: DownloadSeries, ctx: ViewCtx) {
  const { author, status, summary, genres, publisher, ageRating } = series.metadata;
  return {
    author, status, summary, genres, publisher, ageRating,
    adult: series.adult, adultConfigured: series.adultConfigured, adultHiding: ctx.hideAdultLibraries,
  };
}

async function downloadableBook(ctx: ViewCtx, id: string, reply: FastifyReply) {
  const book = await content.book(ctx, id).catch(() => null);
  if (!book) {
    reply.code(404).send({ error: 'not_found' });
    return null;
  }
  if (book.pruned) {
    reply.code(410).send({ error: 'pruned', message: "This chapter's file was deleted from the server; there are no pages to download." });
    return null;
  }
  return book;
}

// Both the browser and the background transfer carry the reader's page versions, placeholder
// metadata, reading direction and personal spread marks in the same manifest.
async function downloadManifest(ctx: ViewCtx, ownerId: string, id: string, book: any) {
  const [pages, readProgress, [series]] = await Promise.all([
    content.bookPages(ctx, id),
    // A backend book can carry a shared account's progress. Only copy this viewer's own row.
    one<{ page: number; completed: boolean; lastModified: Date }>(
      'SELECT page, completed, updated_at AS "lastModified" FROM read_progress WHERE user_id = $1 AND book_id = $2',
      [ownerId, id],
    ),
    book.seriesId ? content.offlineSeries(ctx, [book.seriesId]).catch(() => []) : [],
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
  const marks = await marksFor(ownerId, id, (pages ?? []).length).catch(() => new Map<number, 'join' | 'split'>());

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
    seriesMetadata: series ? seriesMetadata(series, ctx) : undefined,
    title: book.metadata?.title ?? book.name,
    number: book.metadata?.number ?? book.number,
    numberSort: Number.isFinite(numberSort) ? numberSort : undefined,
    scanlator: book.scanlator ?? undefined,
    releaseDate: book.metadata?.releaseDate ?? undefined,
    chapterTitle: book.chapterName ?? undefined,
    readProgress: readProgress ?? undefined,
    pageCount: mapped.length,
    readingDirection,
    mediaType: book.media?.mediaType ?? null,
    coverUrl: `/img/books/${encodeURIComponent(id)}/thumb`,
    totalBytes,
    pages: mapped,
  };
}

const TRANSFER_PATH = '/api/offline-transfer';
const deviceIdSchema = z.string().min(1).max(128);
const transferRequest = z.object({ deviceId: deviceIdSchema.optional() }).optional();
const deviceDownload = z.object({
  bookId: z.string().min(1),
  seriesId: z.string().min(1),
  deviceId: deviceIdSchema,
  status: z.enum(['pending', 'downloading', 'complete', 'error']).default('pending'),
  pageCount: z.number().int().optional(),
  bytes: z.number().int().optional(),
});

async function recordDownload(uid: string, b: z.infer<typeof deviceDownload>, keepComplete = false) {
  await q(
    `INSERT INTO offline_downloads (user_id, book_id, series_id, device_id, status, page_count, bytes, completed_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7, CASE WHEN $5 = 'complete' THEN now() ELSE NULL END)
     ON CONFLICT (user_id, book_id, device_id)
     DO UPDATE SET status = EXCLUDED.status,
                   page_count = COALESCE(EXCLUDED.page_count, offline_downloads.page_count),
                   bytes = COALESCE(EXCLUDED.bytes, offline_downloads.bytes),
                   completed_at = CASE WHEN EXCLUDED.status = 'complete' THEN now() ELSE offline_downloads.completed_at END
     WHERE NOT ($8 AND offline_downloads.status = 'complete')`,
    [uid, b.bookId, b.seriesId, b.deviceId, b.status, b.pageCount ?? null, b.bytes ?? null, keepComplete],
  );
}

export default async function downloadRoutes(app: FastifyInstance) {
  app.get(TRANSFER_PATH, { exposeHeadRoute: false, compress: false }, async (req, reply) => {
    reply.header('Cache-Control', 'private, no-store').header('Vary', '*');
    const challenge = () => reply.code(401).header('WWW-Authenticate', 'Basic realm="Uchiyomi Offline Transfer"').send({ error: 'invalid_transfer' });
    const grant = readTransferGrant(req.headers.authorization);
    if (!grant) return challenge();

    // Follow this session through refresh-token rotation. Signing out or disabling the account
    // invalidates all outstanding grants for it, even when iOS starts the transfer hours later.
    const session = await one<{ role: string; via: string | null }>(
      `SELECT u.role, r.via FROM refresh_tokens r JOIN users u ON u.id = r.user_id
        WHERE (r.session_id = $1 OR (r.session_id IS NULL AND r.id = $1)) AND r.user_id = $2
          AND NOT u.disabled AND r.revoked_at IS NULL AND r.expires_at > now() LIMIT 1`,
      [grant.sessionId, grant.ownerId]);
    if (!session || (withoutCredential(session.via) && clientZone(req) !== 'local'))
      return challenge();
    // Match the regular offline manifest even if the tab temporarily shows adult titles.
    const ctx = await viewCtxFor(grant.ownerId, session.role, { hideAdult: true });
    const book = await downloadableBook(ctx, grant.bookId, reply);
    if (!book) return reply;
    const manifest = { ...await downloadManifest(ctx, grant.ownerId, grant.bookId, book), ownerId: grant.ownerId };
    const { contentLength, stream } = await chapterStream(manifest, offlinePageReader(ctx, grant.bookId));
    if (contentLength !== undefined) reply.header('Content-Length', contentLength);
    return reply.type('application/octet-stream').send(stream);
  });
  await app.register(authenticatedDownloads);
}

async function authenticatedDownloads(app: FastifyInstance) {
  app.addHook('preHandler', authenticate);
  // Same shape as catalog.ts: resolve the viewer once, and let the handlers read it. Without this the
  // manifest reached the raw Komga client, which is not the backend anyone runs -- see below.
  app.addHook('preHandler', async (req) => {
    // Keep saved ratings independent of the current tab's Show 18+ switch.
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
    const ctx = vc(req);
    const book = await downloadableBook(ctx, id, reply);
    if (!book) return reply;
    return downloadManifest(ctx, userIdOf(req), id, book);
  });

  app.post('/api/books/:id/offline-transfer', async (req, reply) => {
    reply.header('Cache-Control', 'private, no-store');
    const { id } = req.params as { id: string };
    const ownerId = userIdOf(req);
    const cookie = req.cookies?.[REFRESH_COOKIE];
    const session = cookie && await validateRefreshToken(cookie);
    if (!session || session.userId !== ownerId || (req.user as { tokenScopes?: string[] }).tokenScopes)
      return reply.code(401).send({ error: 'session_required' });
    if (withoutCredential(session.via) !== ((req.user as { loc?: boolean }).loc === true))
      return reply.code(401).send({ error: 'session_required' });
    const handoff = transferRequest.safeParse(req.body);
    if (!handoff.success) return reply.code(400).send({ error: 'bad_request' });
    const book = await downloadableBook(vc(req), id, reply);
    if (!book) return reply;
    const grant = issueTransferGrant({ bookId: id, ownerId, sessionId: session.sessionId }, session.expiresAt);
    if (handoff.data?.deviceId) {
      // The completed chapter may first be opened without a connection. Record its reference
      // now for server-side rescans, without downgrading an existing complete copy on a retry.
      await recordDownload(ownerId, { bookId: id, seriesId: book.seriesId, deviceId: handoff.data.deviceId, status: 'downloading' }, true);
    }
    return { path: TRANSFER_PATH, grant };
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
    await recordDownload(userIdOf(req), deviceDownload.parse(req.body));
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

import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { fetchAniListEntries } from '../lib/anilist';
import { withAniListMutation, type ScopedQuery } from '../lib/anilistPolicy';
import { logAudit } from '../lib/audit';
import { userIdOf } from '../lib/auth';
import { q } from '../lib/db';
import { linkSeriesWith } from '../lib/trackers';
import { visibleToAll } from '../lib/visibility';

const change = z.object({
  entry: z.string().trim().min(1).max(512).nullable().optional(),
  automatic: z.boolean().optional(),
}).strict().refine((value) => value.entry !== undefined || value.automatic !== undefined);

function aniListMangaId(entry: string): number | null {
  const value = entry.trim();
  const url = URL.parse(value);
  const mangaPath = url && ['https:', 'http:'].includes(url.protocol) && ['anilist.co', 'www.anilist.co'].includes(url.hostname)
    ? /^\/manga\/(\d+)(?:\/|$)/.exec(url.pathname) : null;
  const id = Number(/^\d+$/.test(value) ? value : mangaPath?.[1]);
  return Number.isInteger(id) && id > 0 && id <= 2_147_483_647 ? id : null;
}

async function linkState(qq: ScopedQuery, id: string) {
  const [row] = await qq<{ automatic: boolean; external_id: string | null; title: string | null; manual: boolean }>(
    `SELECT NOT s.anilist_matching_disabled AS automatic, t.external_id, t.title, t.linked_by IS NOT NULL AS manual
       FROM lib_series s
       LEFT JOIN series_trackers t ON t.series_id = s.id AND t.provider = 'anilist'
      WHERE s.id = $1 AND ${visibleToAll('s')}`,
    [id],
  );
  return row ? {
    automatic: row.automatic,
    link: row.external_id ? { id: row.external_id, title: row.title, manual: row.manual } : null,
  } : null;
}

export default async function aniListLinkRoutes(app: FastifyInstance) {
  const path = '/api/admin/series/:id/anilist';
  app.get<{ Params: { id: string } }>(path, async ({ params }, reply) =>
    await linkState(q, params.id) ?? reply.code(404).send({ error: 'not_found' }));

  app.patch<{ Params: { id: string } }>(path, async (req, reply) => {
    const { id } = req.params;
    const parsed = change.safeParse(req.body);
    if (!parsed.success) return reply.code(400).send({ error: 'bad_request' });
    const { entry, automatic } = parsed.data;
    if (!(await linkState(q, id))) return reply.code(404).send({ error: 'not_found' });

    let media: { id: number; title: string | null } | undefined;
    if (typeof entry === 'string') {
      const mediaId = aniListMangaId(entry);
      if (!mediaId) return reply.code(400).send({ error: 'invalid_anilist_entry', message: 'Enter an AniList manga URL or ID.' });
      try {
        const found = (await fetchAniListEntries([mediaId])).get(mediaId);
        if (found?.type !== 'MANGA') return reply.code(404).send({ error: 'anilist_entry_not_found', message: 'AniList has no manga with that ID.' });
        media = { id: found.id, title: found.own[0] ?? null };
      } catch {
        return reply.code(502).send({ error: 'anilist_unavailable', message: 'AniList did not answer. Try again later.' });
      }
    }

    const userId = userIdOf(req);
    const result = await withAniListMutation({ id }, 'manual', async (qq) => {
      const before = await linkState(qq, id);
      if (!before) return null;
      // Unlinking persists until the admin opts back in to automatic matching.
      if (entry === null || automatic !== undefined) {
        await qq('UPDATE lib_series SET anilist_matching_disabled = $2 WHERE id = $1', [id, entry === null || !automatic]);
      }
      if (entry === null) await qq("DELETE FROM series_trackers WHERE series_id = $1 AND provider = 'anilist'", [id]);
      if (media) await linkSeriesWith(qq, id, media.id, media.title, userId);
      if ((entry === null && before.link) || (media && before.link?.id !== String(media.id))) {
        await qq("DELETE FROM tracker_progress WHERE series_id = $1 AND provider = 'anilist'", [id]);
        await qq('DELETE FROM series_other_titles WHERE series_id = $1 AND anilist_id IS NOT NULL', [id]);
        await qq('UPDATE series_auto_details SET anilist_at = NULL WHERE series_id = $1', [id]);
      }
      return linkState(qq, id);
    });
    if (!result.applied || !result.value) return reply.code(404).send({ error: 'not_found' });
    await logAudit('series.anilist_link', {
      userId, req, detail: { seriesId: id, externalId: result.value.link?.id ?? null, automatic: result.value.automatic },
    });
    return result.value;
  });
}

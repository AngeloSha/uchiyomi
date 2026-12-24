import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';

const database = process.env.TEST_DATABASE_URL;

test('series details can replace, disable, unlink and re-enable AniList matching', { skip: !database }, async (t) => {
  process.env.DATABASE_URL = database!;
  process.env.JWT_SECRET ||= 'test-secret-at-least-16-chars';
  const { migrate } = await import('../src/lib/migrate');
  const { q, one, pool } = await import('../src/lib/db');
  const { automaticAniListAllowed, withAniListMutation } = await import('../src/lib/anilistPolicy');
  const { linkSeries } = await import('../src/lib/trackers');
  const { default: Fastify } = await import('fastify');
  const { default: jwt } = await import('@fastify/jwt');
  const { default: adminRoutes } = await import('../src/routes/admin');

  const app = Fastify();
  const seriesId = randomUUID();
  const libraryId = randomUUID();
  const adminId = randomUUID();
  const url = `/api/admin/series/${seriesId}/anilist`;
  const idsAsked: number[] = [];
  t.mock.method(globalThis, 'fetch', async (input: string, init?: RequestInit) => {
    assert.equal(new URL(input).hostname, 'graphql.anilist.co');
    const [id] = JSON.parse(String(init?.body)).variables.ids as number[];
    idsAsked.push(id);
    const media = id === 123 ? [{ id, type: 'MANGA', title: { romaji: 'Correct manga' } }]
      : id === 456 ? [{ id, type: 'ANIME' }] : [];
    return Response.json({ data: { Page: { media } } });
  });
  t.after(async () => {
    await app.close();
    await q('DELETE FROM audit_log WHERE user_id = $1', [adminId]);
    await q('DELETE FROM tracker_progress WHERE series_id = $1', [seriesId]);
    await q('DELETE FROM series_trackers WHERE series_id = $1', [seriesId]);
    await q('DELETE FROM lib_series WHERE id = $1', [seriesId]);
    await q('DELETE FROM libraries WHERE id = $1', [libraryId]);
    await q('DELETE FROM users WHERE id = $1', [adminId]);
    await pool.end();
  });
  await migrate();
  await q('INSERT INTO libraries (id, name, path) VALUES ($1, $1, $1)', [libraryId]);
  await q("INSERT INTO lib_series (id, folder, title, source, library_id) VALUES ($1, $1, 'Generic title', 'local', $2)", [seriesId, libraryId]);
  await q(`INSERT INTO users (id, username, display_name, password_hash, role, auth_kind)
    VALUES ($1::uuid, $1::text, 'AniList test', 'x', 'admin', 'password')`, [adminId]);
  await app.register(jwt, { secret: process.env.JWT_SECRET });
  await app.register(adminRoutes);
  const headers = { authorization: `Bearer ${app.jwt.sign({ sub: adminId, role: 'admin' })}` };
  const get = () => app.inject({ method: 'GET', url, headers });
  const patch = (payload: object) => app.inject({ method: 'PATCH', url, headers, payload });

  assert.equal((await app.inject({ method: 'GET', url })).statusCode, 401);
  assert.equal(await linkSeries(seriesId, 99, 'Wrong manga'), true);
  assert.deepEqual((await get()).json(), { automatic: true, link: { id: '99', title: 'Wrong manga', manual: false } });
  await q("INSERT INTO tracker_progress (user_id, series_id, provider, chapters) VALUES ($1, $2, 'anilist', 42)", [adminId, seriesId]);

  assert.equal((await patch({ entry: 'https://anilist.co.example/manga/123' })).statusCode, 400);
  assert.deepEqual(idsAsked, []);
  assert.equal((await patch({ entry: '456' })).statusCode, 404);
  assert.equal((await get()).json().link.id, '99');
  const corrected = await patch({ entry: 'https://anilist.co/manga/123/correct-manga/' });
  assert.equal(corrected.statusCode, 200, corrected.body);
  assert.deepEqual(corrected.json(), { automatic: true, link: { id: '123', title: 'Correct manga', manual: true } });
  assert.equal(await one('SELECT 1 FROM tracker_progress WHERE series_id = $1', [seriesId]), null);
  assert.equal(await linkSeries(seriesId, 99, 'Wrong manga'), false);

  assert.equal((await patch({ automatic: false })).json().link.id, '123');
  assert.equal(await automaticAniListAllowed({ id: seriesId }, true), false);
  assert.deepEqual((await patch({ entry: null })).json(), { automatic: false, link: null });
  assert.equal(await linkSeries(seriesId, 99, 'Wrong manga'), false);
  const staleLookup = await withAniListMutation({ id: seriesId }, 'automatic', async () => assert.fail('disabled matching applied'), true);
  assert.equal(staleLookup.applied, false);
  assert.deepEqual((await get()).json(), { automatic: false, link: null });

  const linkedWhileOff = await patch({ entry: '123' });
  assert.equal(linkedWhileOff.json().link.id, '123');
  assert.equal(linkedWhileOff.json().automatic, false);
  await patch({ entry: null });
  assert.deepEqual((await patch({ automatic: true })).json(), { automatic: true, link: null });
  assert.equal(await linkSeries(seriesId, 99, 'Wrong manga'), true);
});

// What the 18+ switch hides besides 18+ libraries: admin-named genres and sources.
//
// adultLibrary.int.test.ts is the sweep that proves the switch reaches every listing; this file proves the
// two lists behind Admin → Settings → 18+ filter feed that same switch, and nothing more:
//   - a genre on `server_settings.adult_genres` takes a series off a listing while the switch is off, the
//     same request with `?adult=1` brings it back, and an admin genre override wins over what the scan
//     read -- the same precedence the age rating has;
//   - `series_overrides.adult_exempt` lets one series through, and the meta route does not clear it when a
//     client (the edit modal of an older build, a script) leaves the field out;
//   - a source on `adult_sources` leaves the source list and the cross-source fan-out exactly as a
//     self-declared NSFW source does, and is not asked at all;
//   - the genre list is read in SQL from its column (browsable() cannot bind), so a hostile value stored
//     straight into the column, past the PATCH route, must neither break a listing nor change its answer,
//     and a legitimate name with an apostrophe must still match;
//   - #535's per-library rules: a library ticked in the filter hides only its own series, a genre scoped to some
//     libraries hides only there (and marks nothing outside every library), and neither touches what an account
//     limited below 18 may open.
//
// Skipped automatically unless TEST_DATABASE_URL is set.
import test from 'node:test';
import assert from 'node:assert/strict';

const DSN = process.env.TEST_DATABASE_URL;
if (DSN) {
  process.env.DATABASE_URL = DSN;
  process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-secret-at-least-16-chars';
  process.env.CONFIG_DIR = process.env.CONFIG_DIR || '/tmp/uchiyomi-test-config';
  process.env.LIBRARY_BACKEND = 'owned';
}
const skip = DSN ? false : 'set TEST_DATABASE_URL to run';

const LIB = 'lib_af_clean';
const TAGGED = 's_af_tagged';
const EXEMPT = 's_af_exempt';
const RETAGGED = 's_af_retagged';
const QUOTED = 's_af_quoted';
const PLAIN = 's_af_plain';
const SERIES = [TAGGED, EXEMPT, RETAGGED, QUOTED, PLAIN];
/** #535: a second unrated library, the one the per-library rules name, and a series in each carrying the scoped genre. */
const LIB_R18 = 'lib_af_r18';
const R18_PLAIN = 's_af_r18_plain';
const R18_SCOPED = 's_af_r18_yuri';
const CLEAN_SCOPED = 's_af_clean_yuri';
const PER_LIB = [R18_PLAIN, R18_SCOPED, CLEAN_SCOPED];
const TITLE = (id: string) => `Zzz AF ${id}`;
const ADMIN = 'af-admin';
const MEMBER = 'af-member';
const CAPPED = 'af-capped';
const NAMED_SRC = 'af-src-named';
const CLEAN_SRC = 'af-src-clean';
/** A site whose search results name genres (v0.55.4): one carries a genre on the list, spelt as another site spells it. */
const GENRE_SRC = 'af-src-genre';

const asked: Record<string, number> = { [NAMED_SRC]: 0, [CLEAN_SRC]: 0 };
function fakeSource(id: string, name: string) {
  return {
    id, name,
    async search(term: string) { asked[id]++; return [{ sourceId: `${id}-1`, source: id, title: `${term} ${id}` }]; },
    async getSeries(sid: string) { return { sourceId: sid, source: id, title: name }; },
    async listChapters() { return []; },
    async getPageUrls() { return []; },
    async latest() { return []; },
    async popular() { return []; },
  };
}

test('the 18+ filter hides named genres and sources, and nothing else', { skip }, async (t) => {
  const { migrate } = await import('../src/lib/migrate');
  const { q } = await import('../src/lib/db');
  const { invalidateAdultFilter, applyAdultHiding } = await import('../src/lib/visibility');
  const Fastify = (await import('fastify')).default;
  const jwt = (await import('@fastify/jwt')).default;
  const { registerAdapter } = await import('../src/lib/sources');
  await migrate();
  registerAdapter(fakeSource(NAMED_SRC, 'Zzz Named Source') as any);
  registerAdapter(fakeSource(CLEAN_SRC, 'Zzz Clean Source') as any);
  registerAdapter({
    ...fakeSource(GENRE_SRC, 'Zzz Genre Source'),
    async search(term: string) {
      return [
        { sourceId: `${GENRE_SRC}-1`, source: GENRE_SRC, title: `${term} tagged`, genres: ['Action', 'zzzaf ECCHI  '] },
        { sourceId: `${GENRE_SRC}-2`, source: GENRE_SRC, title: `${term} clean`, genres: ['Action'] },
      ];
    },
  } as any);

  const cleanup = async () => {
    await q('DELETE FROM series_overrides WHERE series_id = ANY($1)', [[...SERIES, ...PER_LIB]]).catch(() => {});
    await q('DELETE FROM lib_series WHERE id = ANY($1)', [[...SERIES, ...PER_LIB]]).catch(() => {});
    await q('DELETE FROM libraries WHERE id = ANY($1)', [[LIB, LIB_R18]]).catch(() => {});
    await q('DELETE FROM users WHERE username = ANY($1)', [[ADMIN, MEMBER, CAPPED]]).catch(() => {});
    // Shared database: leaving a list behind would quietly change what every later suite's listings return.
    await q(`UPDATE server_settings SET adult_genres = '[]'::jsonb, adult_sources = '[]'::jsonb, adult_hiding = true,
               adult_libraries = '[]'::jsonb, adult_genre_scopes = '{}'::jsonb WHERE id = 1`).catch(() => {});
    applyAdultHiding(true);
    invalidateAdultFilter();
  };
  await cleanup();

  await q(`INSERT INTO libraries (id, name, path, age_rating) VALUES ($1,'AF Clean Shelf','/af-clean',NULL)`, [LIB]);
  // Every series sits on an UNRATED library, so nothing here can be hidden by the library rule; the only
  // thing that can take one off a listing is the genre list under test. Mixed case and a stray space on
  // purpose: the filter folds case and trims in SQL, on both sides, and must still match what the scanner wrote.
  const genresOf: Record<string, string[]> = {
    [TAGGED]: ['Action', 'ZzzAF Ecchi '],
    [EXEMPT]: ['ZzzAF Ecchi'],
    [RETAGGED]: ['ZzzAF Ecchi'],
    [QUOTED]: ["ZzzAF Boys' Love"],
    [PLAIN]: ['Action'],
  };
  for (const sid of SERIES) {
    await q(
      `INSERT INTO lib_series (id, source, title, folder, books_count, library_id, genres, latest_mtime, created_at)
       VALUES ($1,'T!af',$2,$3,1,$4,$5, 1, now())`,
      [sid, TITLE(sid), `T!af/${sid}`, LIB, genresOf[sid]],
    );
  }
  await q(`INSERT INTO libraries (id, name, path, age_rating) VALUES ($1,'AF R18 Shelf','/af-r18',NULL)`, [LIB_R18]);
  for (const [sid, lib, genres] of [[R18_PLAIN, LIB_R18, ['Action']], [R18_SCOPED, LIB_R18, ['ZzzAF Yuri']], [CLEAN_SCOPED, LIB, ['zzzaf yuri ']]] as const) {
    await q(
      `INSERT INTO lib_series (id, source, title, folder, books_count, library_id, genres, latest_mtime, created_at)
       VALUES ($1,'T!af',$2,$3,1,$4,$5, 1, now())`,
      [sid, TITLE(sid), `T!af/${sid}`, lib, [...genres]],
    );
  }
  // The admin re-tagged this one without the adult genre; the override is what counts.
  await q(`INSERT INTO series_overrides (series_id, genres) VALUES ($1, ARRAY['Action'])`, [RETAGGED]);

  const admin = (await q<{ id: string }>(
    `INSERT INTO users (username, display_name, password_hash, role, auth_kind) VALUES ($1,$1,'x','admin','password') RETURNING id`,
    [ADMIN],
  ))[0].id;
  const mkUser = async (name: string, cap: number | null) => (await q<{ id: string }>(
    `INSERT INTO users (username, display_name, password_hash, role, auth_kind, max_age_rating)
     VALUES ($1,$1,'x','user','password',$2) RETURNING id`, [name, cap],
  ))[0].id;
  const member = await mkUser(MEMBER, null);
  const capped = await mkUser(CAPPED, 16);
  const app = Fastify();
  await app.register(jwt, { secret: process.env.JWT_SECRET! });
  await app.register((await import('../src/routes/catalog')).default);
  await app.register((await import('../src/routes/downloads')).default);
  await app.register((await import('../src/routes/sources')).default);
  await app.register((await import('../src/routes/admin')).default);
  await app.ready();
  const headers = { authorization: `Bearer ${app.jwt.sign({ sub: admin, role: 'admin' })}` };

  /** Which of this file's series the library grid lists. */
  const listed = async (adult = false): Promise<string[]> => {
    const r = await app.inject({ method: 'POST', url: `/api/series/search${adult ? '?adult=1' : ''}`, headers,
      payload: { query: 'Zzz AF', size: 100 } });
    assert.equal(r.statusCode, 200, `the listing failed: ${r.body}`);
    return SERIES.filter((sid) => r.body.includes(sid)).sort();
  };
  const saved = async (id: string) => {
    const r = await app.inject({ method: 'POST', url: '/api/downloads/series-metadata?adult=1', headers, payload: { seriesIds: [id] } });
    assert.equal(r.statusCode, 200, r.body);
    return r.json().series[0];
  };
  const patch = async (body: Record<string, unknown>) => {
    const r = await app.inject({ method: 'PATCH', url: '/api/admin/settings', headers, payload: body });
    assert.equal(r.statusCode, 200, r.body);
    return r.json();
  };

  try {
    await t.test('PREMISE: with empty lists nothing of ours is hidden', async () => {
      assert.deepEqual(await listed(), [...SERIES].sort());
    });

    /** What `/api/adult-filter` tells this account. */
    const offered = async (id: string, role = 'user') => {
      const r = await app.inject({ method: 'GET', url: '/api/adult-filter',
        headers: { authorization: `Bearer ${app.jwt.sign({ sub: id, role })}` } });
      assert.equal(r.statusCode, 200, r.body);
      // Only the flags cross the wire, never the lists: they are admin settings. `hiding` is the server's own switch (#406).
      assert.deepEqual(Object.keys(r.json()), ['configured', 'hiding']);
      return r.json().configured as boolean;
    };

    await t.test('/api/adult-filter says whether a reveal would change anything, and nothing more', async () => {
      // Library and Home render "Show 18+" from this when no 18+ library exists. Reintroduce by answering
      // from the library list alone: the second assertion fails, and a genre-only filter has no off switch.
      assert.equal(await offered(member), false, 'empty lists still offered a reveal');
      await patch({ adultGenres: ['zzzaf only'] });
      assert.equal(await offered(member), true, 'a configured genre did not offer the reveal to a member');
      assert.equal(await offered(admin, 'admin'), true);
      assert.equal(await offered(capped), false, 'an account capped below 18 was offered the reveal');
      await patch({ adultGenres: [], adultSources: [NAMED_SRC] });
      assert.equal(await offered(member), true, 'a configured source did not offer the reveal');
      await patch({ adultSources: [] });
      assert.equal(await offered(member), false, 'emptying the lists did not withdraw it');
    });

    await t.test('one series rated 18+ on its own offers the reveal that brings it back (#542)', async () => {
      // Reintroduce by answering from the filter's lists alone: the series leaves every shelf with no Show 18+ anywhere.
      await q('UPDATE lib_series SET age_rating = 18 WHERE id = $1', [PLAIN]);
      assert.ok(!(await listed()).includes(PLAIN), 'PREMISE: its own rating hides it');
      assert.equal(await offered(member), true, 'hidden, with nothing offered to show it');
      assert.equal(await offered(admin, 'admin'), true);
      assert.equal(await offered(capped), false, 'an account capped below 18 was told the server holds an 18+ series');
      // Always shown, it is not hidden, so there is nothing to reveal.
      await q(`INSERT INTO series_overrides (series_id, adult_exempt) VALUES ($1, true)
               ON CONFLICT (series_id) DO UPDATE SET adult_exempt = true`, [PLAIN]);
      assert.equal(await offered(member), false, 'Always show still offered a reveal');
      await q('UPDATE series_overrides SET adult_exempt = false WHERE series_id = $1', [PLAIN]);
      // The admin's rating wins over the scan's, both ways.
      await q('UPDATE series_overrides SET age_rating = 13 WHERE series_id = $1', [PLAIN]);
      assert.equal(await offered(member), false, 'the admin rated it 13 and it still counted');
      await q('DELETE FROM series_overrides WHERE series_id = $1', [PLAIN]);
      await q('UPDATE lib_series SET age_rating = NULL WHERE id = $1', [PLAIN]);
      assert.equal(await offered(member), false);
    });

    await t.test('a named genre leaves the listing, and ?adult=1 brings it back', async () => {
      const row = await patch({ adultGenres: ['  ZZZAF Ecchi', "zzzaf boys' love"] });
      assert.deepEqual(row.adult_genres, ['ZZZAF Ecchi', "zzzaf boys' love"], 'stored as typed, trimmed; case is folded where it is matched');
      // RETAGGED stays: its override says Action only. The apostrophe genre is hidden, so quoting kept it
      // a match rather than a syntax error or a silent miss.
      assert.deepEqual(await listed(), [PLAIN, RETAGGED].sort(),
        'the named genres did not hide exactly the series carrying them');
      assert.deepEqual(await listed(true), [...SERIES].sort(), 'the reveal did not bring them back');
    });

    await t.test("the digest's context carries no lists and still hides the named genres", async () => {
      // notify/index.ts builds { ...viewer, hideAdultLibraries: !includeAdult } without loading the lists, so a
      // target that excluded 18+ still named genre-tagged series. Reintroduce by interpolating ctx.adultGenres
      // into browsable() again: TAGGED, EXEMPT and QUOTED come back.
      const { browsableIds, SYSTEM_CTX } = await import('../src/lib/visibility');
      const allowed = await browsableIds(SERIES, { ...SYSTEM_CTX, hideAdultLibraries: true });
      assert.deepEqual([...allowed].sort(), [PLAIN, RETAGGED].sort());
    });

    await t.test('a series the switch hides is still fillable by id', async () => {
      // "Show 18+" is a surfacing preference. A route acting on a series someone opened answers to the
      // permission, visible(), not to it: through browsable(), "Find missing chapters" was a 404 -- for an 18+
      // library already on main, and for every genre-tagged series once genres could be named.
      const r = await app.inject({ method: 'POST', url: '/api/sources/fill/scan', headers, payload: { seriesId: TAGGED } });
      assert.notEqual(r.statusCode, 404, `fill/scan refused a series its viewer opened: ${r.body}`);
    });

    await t.test('adult_exempt lets one series through, and a save that omits it keeps it', async () => {
      const put = (payload: Record<string, unknown>) =>
        app.inject({ method: 'PUT', url: `/api/admin/series/${EXEMPT}/meta`, headers, payload });
      assert.equal((await put({ title: TITLE(EXEMPT), adultExempt: true })).statusCode, 200);
      assert.ok((await listed()).includes(EXEMPT), 'the exemption did not let the series through');
      // Reintroduce by writing `adult_exempt = $8` without the COALESCE: an ordinary retitle clears it.
      assert.equal((await put({ title: TITLE(EXEMPT) })).statusCode, 200);
      assert.ok((await listed()).includes(EXEMPT), 'a metadata save without adultExempt cleared the exemption');
      const s = await app.inject({ method: 'GET', url: `/api/series/${EXEMPT}`, headers });
      assert.equal(s.json().overrides?.adultExempt, true, 'the edit modal cannot seed its checkbox');
      assert.equal((await saved(EXEMPT)).adult, false, 'offline Library ignores Always show');
      assert.equal((await saved(RETAGGED)).adult, false, 'offline Library ignores the genre override');
      assert.equal((await saved(TAGGED)).adult, true, 'revealing 18+ during refresh must not change the saved genre flag');
      assert.equal((await put({ title: TITLE(EXEMPT), adultExempt: false })).statusCode, 200);
      assert.ok(!(await listed()).includes(EXEMPT), 'the exemption could not be turned off');
    });

    await t.test('a capped account still cannot open an exempt 18+ series', async () => {
      // "Always show" is a shelf switch, not a permission. PR #130 also let it lift an account's age limit in
      // visible(), and v0.50.0 left that part out: the admin lets a capped account read one title by rating it
      // lower. Reintroduce by OR-ing `adult_exempt` into visible()'s cap clause: the capped account sees it.
      const { seriesVisible, viewCtxFor } = await import('../src/lib/visibility');
      await q(`INSERT INTO series_overrides (series_id, age_rating, adult_exempt) VALUES ($1, 18, true)
               ON CONFLICT (series_id) DO UPDATE SET age_rating = 18, adult_exempt = true`, [EXEMPT]);
      try {
        assert.equal(await seriesVisible(EXEMPT, await viewCtxFor(member, 'user')), true, 'PREMISE: an uncapped member sees it');
        assert.equal(await seriesVisible(EXEMPT, await viewCtxFor(capped, 'user')), false,
          'an account capped at 16 sees a series rated 18 because it is on "Always show"');
      } finally {
        await q(`UPDATE series_overrides SET age_rating = NULL, adult_exempt = false WHERE series_id = $1`, [EXEMPT]);
      }
    });

    await t.test('the PATCH route keeps any label and drops only what is not one', async () => {
      // Nothing configured here ever reaches a query string, so no character needs refusing for safety: a
      // curly apostrophe or a non-Latin script is a real genre, and the old whitelist was dropping both.
      // Control characters are not labels.
      const row = await patch({ adultGenres: ['ok genre', 'Boys’ Love', 'line\nbreak', "x' OR 'a'='a", 'อีโรติก'] });
      assert.deepEqual(row.adult_genres, ['ok genre', 'Boys’ Love', "x' OR 'a'='a", 'อีโรติก']);
    });

    await t.test('the PATCH route takes 500 genres and refuses a 501st (#534)', async () => {
      // 60 used to be the cap, and the 61st genre was a bare 400 the sheet showed as "Could not save".
      // Reintroduce by putting adultGenres back to .max(60) in routes/admin.ts: the 500 below is refused.
      const many = Array.from({ length: 500 }, (_, i) => `zzzaf tag ${i}`);
      const row = await patch({ adultGenres: many });
      assert.equal(row.adult_genres.length, 500);
      const over = await app.inject({ method: 'PATCH', url: '/api/admin/settings', headers, payload: { adultGenres: [...many, 'zzzaf tag 500'] } });
      // The route lets zod throw; the server's error handler answers that 400, and this bare test app 500. Either way the
      // 501st is refused for its length.
      assert.notEqual(over.statusCode, 200, over.body);
      assert.match(over.body, /too_big/, over.body);
      await patch({ adultGenres: [] });
    });

    await t.test('a hostile value stored past the route neither breaks a listing nor widens it', async () => {
      // Straight into the column, as a restored backup or a hand edit would put it. browsable() cannot
      // bind, so this is the value that would reach SQL if the sanitiser were skipped anywhere.
      const hostile = [
        "zzzaf ecchi') OR true OR lower('x", "')) OR 1=1 --", "zzzaf ecchi'; DROP TABLE lib_series; --",
        '$1', 'e\\\' OR true --', 'zzzaf ecchi',
      ];
      await q('UPDATE server_settings SET adult_genres = $1::jsonb WHERE id = 1', [JSON.stringify(hostile)]);
      invalidateAdultFilter();
      // Every value is data the query COMPARES and never parses, so none can do anything but fail to match a
      // genre. Exactly the plain 'zzzaf ecchi' series are hidden (EXEMPT's exemption was switched off above):
      // no error (the listing answers 200 inside `listed`), nothing hidden that should not be, nothing shown
      // that should not.
      assert.deepEqual(await listed(), [PLAIN, QUOTED, RETAGGED].sort());
      const n = await q<{ n: string }>('SELECT count(*)::text AS n FROM lib_series WHERE id = ANY($1)', [SERIES]);
      assert.equal(Number(n[0].n), SERIES.length);
    });

    await t.test('a named source leaves Discover like a self-declared adult one, and is not asked', async () => {
      await patch({ adultGenres: [], adultSources: [NAMED_SRC.toUpperCase()] });
      const ids = async (url: string) =>
        ((await app.inject({ method: 'GET', url, headers })).json().content as Array<{ id: string }>).map((s) => s.id);
      assert.ok(!(await ids('/api/sources')).includes(NAMED_SRC), 'the named source is still listed');
      assert.ok((await ids('/api/sources')).includes(CLEAN_SRC), 'the filter took the clean source too');
      assert.ok((await ids('/api/sources?adult=1')).includes(NAMED_SRC), 'the reveal did not bring it back');
      assert.ok((await ids('/api/sources?adult=1&adult=1')).includes(NAMED_SRC), 'a duplicate adult param must still reveal');

      const before = { ...asked };
      const r = await app.inject({ method: 'GET', url: '/api/sources/search-all?q=Zzzafhidden', headers });
      assert.equal(r.statusCode, 200);
      assert.equal(asked[NAMED_SRC] - before[NAMED_SRC], 0, 'the fan-out still asked the named source');
      assert.equal(asked[CLEAN_SRC] - before[CLEAN_SRC], 1, 'PREMISE: the fan-out asked nobody');
    });

    await t.test('a genre is matched as the library matches it, in Discover search too (v0.55.4)', async () => {
      // Discover's 18+ filter reads the same list (lib/searchAll.ts ratingOf), folded the way browsable() folds it:
      // trimmed and case-blind on both sides. Reintroduce by matching genres as written: the tagged title stays under
      // Hide 18+ and is missing from 18+ only.
      await patch({ adultGenres: ['  ZZZAF Ecchi'], adultSources: [] });
      const search = async (qs: string) => {
        const r = await app.inject({ method: 'GET', url: `/api/sources/search-all?q=Zzzafgenre&wait=3000${qs}`, headers });
        assert.equal(r.statusCode, 200, r.body);
        return (r.json().content as Array<{ title: string; rating?: string }>)
          .filter((g) => g.title === 'Zzzafgenre tagged' || g.title === 'Zzzafgenre clean').map((g) => `${g.title}:${g.rating ?? '?'}`).sort();
      };
      assert.deepEqual(await search('&adult=1'), ['Zzzafgenre clean:safe', 'Zzzafgenre tagged:adult'], 'a genre is matched as the library matches it');
      assert.deepEqual(await search('&adult=1&rating=safe'), ['Zzzafgenre clean:safe']);
      assert.deepEqual(await search('&adult=1&rating=adult'), ['Zzzafgenre tagged:adult']);
      // With the list empty again, genres prove nothing either way.
      await patch({ adultGenres: [] });
      assert.deepEqual(await search('&adult=1'), ['Zzzafgenre clean:?', 'Zzzafgenre tagged:?']);
    });

    /** Which of the #535 series a listing names, as `listed` does for the others. */
    const listedPer = async (adult = false, h: Record<string, string> = headers): Promise<string[]> => {
      const r = await app.inject({ method: 'POST', url: `/api/series/search${adult ? '?adult=1' : ''}`, headers: h,
        payload: { query: 'Zzz AF', size: 100 } });
      assert.equal(r.statusCode, 200, `the listing failed: ${r.body}`);
      return PER_LIB.filter((sid) => r.body.includes(sid)).sort();
    };
    const as = (id: string) => ({ authorization: `Bearer ${app.jwt.sign({ sub: id, role: 'user' })}` });
    const libsFor = async (h: Record<string, string>) =>
      ((await app.inject({ method: 'GET', url: '/api/libraries', headers: h })).json() as Array<{ id: string; adult: boolean }>);

    await t.test('PREMISE (#535): with no per-library rules every series of both libraries is listed', async () => {
      await patch({ adultGenres: [], adultSources: [] });
      assert.deepEqual(await listedPer(), [...PER_LIB].sort());
    });

    await t.test('a ticked library hides only its own series (#535), and opens to a capped account as before', async () => {
      // Reintroduce by dropping the adult_libraries clause from browsable(): R18_PLAIN and R18_SCOPED stay listed.
      const row = await patch({ adultLibraries: [LIB_R18, LIB_R18, 'not a library id!'] });
      assert.deepEqual(row.adult_libraries, [LIB_R18], 'stored de-duplicated, and an id no library could have is dropped');
      assert.deepEqual(await listedPer(), [CLEAN_SCOPED], 'the tick did not hide exactly that library');
      assert.equal((await saved(R18_PLAIN)).adult, true, 'offline Library ignores a ticked library');
      assert.equal((await saved(CLEAN_SCOPED)).adult, false, 'offline Library applied the tick to another library');
      assert.deepEqual(await listed(), [...SERIES].sort(), 'the tick reached another library');
      assert.deepEqual(await listedPer(true), [...PER_LIB].sort(), 'the reveal did not bring them back');
      // The library list marks it 18+ for whoever may reveal it, so its tab hides with the rated ones'; and the reveal is
      // offered on its account. Reintroduce by marking rated libraries alone in owned.libraries: the first assert fails.
      assert.equal((await libsFor(as(member))).find((l) => l.id === LIB_R18)?.adult, true, 'the ticked library is not marked 18+');
      assert.equal((await libsFor(as(member))).find((l) => l.id === LIB)?.adult, false);
      assert.equal(await offered(member), true, 'a ticked library did not offer the reveal');
      // Surfacing only. The capped account is never offered the reveal, its listing stays tidy, and it still opens every
      // series in the library: the tick is not libraries.age_rating. Reintroduce by reading adult_libraries in visible():
      // seriesVisible answers false.
      const { seriesVisible, viewCtxFor } = await import('../src/lib/visibility');
      assert.equal(await offered(capped), false, 'an account capped below 18 was offered the reveal');
      assert.equal((await libsFor(as(capped))).find((l) => l.id === LIB_R18)?.adult, false, 'the capped account was offered a reveal by the library list');
      assert.deepEqual(await listedPer(false, as(capped)), [CLEAN_SCOPED]);
      for (const sid of [R18_PLAIN, R18_SCOPED]) {
        assert.equal(await seriesVisible(sid, await viewCtxFor(capped, 'user', { hideAdult: true })), true, `the tick refused ${sid} to a capped account`);
      }
      // "Always show" lets one series out of a ticked library, as out of a rated one.
      await q(`INSERT INTO series_overrides (series_id, adult_exempt) VALUES ($1, true)
               ON CONFLICT (series_id) DO UPDATE SET adult_exempt = true`, [R18_PLAIN]);
      try {
        assert.deepEqual(await listedPer(), [CLEAN_SCOPED, R18_PLAIN].sort(), '"Always show" did not lift the tick');
      } finally {
        await q('DELETE FROM series_overrides WHERE series_id = $1', [R18_PLAIN]);
      }
      await patch({ adultLibraries: [] });
      assert.deepEqual(await listedPer(), [...PER_LIB].sort(), 'unticking did not bring them back');
      assert.equal(await offered(member), false, 'an emptied tick list still offered the reveal');
    });

    await t.test('a scoped genre hides only in the libraries it names (#535); an unscoped one everywhere, as before', async () => {
      // Unscoped first: the genre counts in every library, exactly as a list stored before #535 does.
      await patch({ adultGenres: ['ZzzAF Yuri'] });
      assert.deepEqual(await listedPer(), [R18_PLAIN], 'PREMISE: an unscoped genre hides in every library');
      // Scoped to the R18 shelf: the clean shelf's series with the same genre comes back. Spelt differently on purpose:
      // the scope's key folds as the genre list does. Reintroduce a plain IN over adult_genres in adultGenreSql:
      // CLEAN_SCOPED stays hidden.
      const row = await patch({ adultGenreLibraries: { ' zzzaf YURI': [LIB_R18], 'zzzaf unused': [] } });
      assert.deepEqual(row.adult_genre_scopes, { 'zzzaf YURI': [LIB_R18] }, 'stored trimmed, and an empty scope (every library) dropped');
      assert.deepEqual(await listedPer(), [CLEAN_SCOPED, R18_PLAIN].sort(), 'the scoped genre did not hide only in its library');
      assert.equal((await saved(R18_SCOPED)).adult, true, 'offline Library ignores the scoped genre');
      assert.equal((await saved(CLEAN_SCOPED)).adult, false, 'offline Library treated a scoped genre as global');
      assert.deepEqual(await listedPer(true), [...PER_LIB].sort(), 'the reveal did not bring it back');
      // Other genres on the list keep counting everywhere: TAGGED and EXEMPT carry Ecchi in the clean library.
      await patch({ adultGenres: ['ZzzAF Yuri', 'ZzzAF Ecchi'] });
      assert.deepEqual(await listed(), [PLAIN, QUOTED, RETAGGED].sort(), 'a scope on one genre changed another');
      // The digest's context carries no lists: the scope is read in SQL, so it holds there too.
      const { browsableIds, SYSTEM_CTX, seriesVisible, viewCtxFor } = await import('../src/lib/visibility');
      assert.deepEqual([...await browsableIds(PER_LIB, { ...SYSTEM_CTX, hideAdultLibraries: true })].sort(), [CLEAN_SCOPED, R18_PLAIN].sort());
      // Never a permission: the capped account opens the series the scoped genre hides.
      assert.equal(await seriesVisible(R18_SCOPED, await viewCtxFor(capped, 'user', { hideAdult: true })), true);
      // The automatic banner rule reads the same predicate; it must at least still be a query.
      const { heroEligible } = await import('../src/lib/autoHero');
      await q(`SELECT s.id FROM lib_series s WHERE s.id = ANY($1) AND ${heroEligible('s')}`, [PER_LIB]);
      // A stored scope value this build does not understand (a hand edit) is no scope at all: the genre counts everywhere.
      await q(`UPDATE server_settings SET adult_genre_scopes = '["zzzaf yuri"]'::jsonb WHERE id = 1`);
      invalidateAdultFilter();
      assert.deepEqual(await listedPer(), [R18_PLAIN], 'a non-object scope value changed the rule');
      await patch({ adultGenres: [], adultGenreLibraries: {} });
    });

    await t.test('a scoped genre does not mark a Discover result, which is in no library (#535)', async () => {
      // Reintroduce by comparing ratingOf against the whole genre list: the tagged title still reads 18+.
      const search = async () => {
        const r = await app.inject({ method: 'GET', url: '/api/sources/search-all?q=Zzzafscope&wait=3000&adult=1', headers });
        assert.equal(r.statusCode, 200, r.body);
        return (r.json().content as Array<{ title: string; rating?: string }>)
          .filter((g) => g.title.startsWith('Zzzafscope ')).map((g) => `${g.title}:${g.rating ?? '?'}`).sort();
      };
      await patch({ adultGenres: ['ZzzAF Ecchi'] });
      assert.ok((await search()).includes('Zzzafscope tagged:adult'), 'PREMISE: an unscoped genre marks the result');
      await patch({ adultGenreLibraries: { 'zzzaf ecchi': [LIB_R18] } });
      assert.ok(!(await search()).includes('Zzzafscope tagged:adult'), 'a genre scoped to a library marked a result in none');
      await patch({ adultGenres: [], adultGenreLibraries: {} });
    });

    await t.test('the PATCH route refuses a 501st scoped genre (#535)', async () => {
      // Reintroduce by dropping the refine on adultGenreLibraries: the 501 below is stored.
      const many = Object.fromEntries(Array.from({ length: 501 }, (_, i) => [`zzzaf tag ${i}`, [LIB_R18]]));
      const over = await app.inject({ method: 'PATCH', url: '/api/admin/settings', headers, payload: { adultGenreLibraries: many } });
      assert.notEqual(over.statusCode, 200, over.body);
    });

    await t.test("with the server's 18+ hiding off (#406), nothing is hidden, and an age limit still holds", async () => {
      // Reintroduce by reading the query alone in hideAdult: the named source and the genre's series stay hidden.
      await patch({ adultGenres: ['ZzzAF Ecchi'], adultSources: [NAMED_SRC], adultHiding: false });
      const settings = await app.inject({ method: 'GET', url: '/api/admin/settings', headers });
      assert.equal(settings.json().adult_hiding, false, 'the switch is stored and read back');
      assert.equal((await saved(TAGGED)).adultHiding, false, 'offline Library ignored the server switch');
      assert.deepEqual(await listed(), [...SERIES].sort(), 'a series with a genre on the list is listed without adult=1');
      const ids = async (url: string, h: Record<string, string> = headers) =>
        ((await app.inject({ method: 'GET', url, headers: h })).json().content as Array<{ id: string }>).map((s) => s.id);
      assert.ok((await ids('/api/sources')).includes(NAMED_SRC), 'a source rated Adult only is listed without adult=1');
      const before = { ...asked };
      await app.inject({ method: 'GET', url: '/api/sources/search-all?q=Zzzafopen', headers });
      assert.equal(asked[NAMED_SRC] - before[NAMED_SRC], 1, 'the fan-out asks it too');
      // The web app drops Show 18+: there is nothing to reveal.
      const member_ = { authorization: `Bearer ${app.jwt.sign({ sub: member, role: 'user' })}` };
      assert.deepEqual((await app.inject({ method: 'GET', url: '/api/adult-filter', headers: member_ })).json(), { configured: false, hiding: false });
      // The age limit is a permission, never this switch: the capped account is still refused the Adult only source.
      const capped_ = { authorization: `Bearer ${app.jwt.sign({ sub: capped, role: 'user' })}` };
      assert.ok(!(await ids('/api/sources', capped_)).includes(NAMED_SRC), 'a capped account reached a source rated Adult only');
      assert.ok((await ids('/api/sources', capped_)).includes(CLEAN_SRC), 'PREMISE: the capped account lists sources');
      // Back on, as it was.
      await patch({ adultHiding: true });
      assert.ok(!(await ids('/api/sources')).includes(NAMED_SRC), 'switched back on, the source is hidden again');
      assert.equal((await app.inject({ method: 'GET', url: '/api/adult-filter', headers: member_ })).json().hiding, true);
    });
  } finally {
    await app.close();
    await cleanup();
  }
});

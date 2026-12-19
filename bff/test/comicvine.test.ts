// The ComicVine client (#508, lib/comicvine.ts) against a scripted fetch: no network, no database (the key is handed in
// through configureComicVine). What is pinned is what ComicVine asks of a client -- a key, our own User-Agent, one
// request at a time and a gap between them, at most HOURLY_CAP an hour per resource, an hour's rest after a 420 -- and
// what the rest of the server gets back: plain-text descriptions, numbers as numbers, no placeholder covers, answers
// cached, and a volume picked only when it is unmistakably the series.
import test from 'node:test';
import assert from 'node:assert/strict';

process.env.DATABASE_URL = process.env.DATABASE_URL || 'postgres://nobody@127.0.0.1:1/none';
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-secret-at-least-16-chars';
process.env.CONFIG_DIR = process.env.CONFIG_DIR || '/tmp/uchiyomi-test-config';
delete process.env.COMICVINE_API_KEY;

type Call = { url: URL; headers: Record<string, string>; signal: unknown };
const calls: Call[] = [];
let answer: (u: URL) => { status?: number; body: unknown } = () => ({ body: { status_code: 1, error: 'OK', results: [] } });
const fakeFetch = (async (u: any, init?: any) => {
  const url = new URL(String(u));
  calls.push({ url, headers: init?.headers ?? {}, signal: init?.signal });
  const a = answer(url);
  return new Response(JSON.stringify(a.body), { status: a.status ?? 200, headers: { 'content-type': 'application/json' } });
}) as typeof fetch;

const SAGA = {
  id: 43350, name: 'Saga', aliases: 'Saga of Alana\r\n', start_year: '2012', publisher: { id: 513, name: 'Image' },
  image: { original_url: 'https://comicvine.gamespot.com/a/uploads/original/saga.jpg', small_url: 'https://comicvine.gamespot.com/a/uploads/small/saga.jpg' },
  count_of_issues: 66, site_detail_url: 'https://comicvine.gamespot.com/saga/4050-43350/',
  deck: 'Space opera.', description: '<p>The epic of <b>Alana</b> &amp; Marko.</p><figure><img src=\"x\"><figcaption>Cover</figcaption></figure><h4>Collected</h4><ul><li>Vol 1</li></ul>',
};
const BATMAN_2011 = { id: 42721, name: 'Batman', start_year: '2011', count_of_issues: 57, image: {}, description: '' , deck: 'New 52.' };
const BATMAN_2016 = { id: 91273, name: 'Batman', start_year: '2016', count_of_issues: 160, image: { original_url: 'https://x.invalid/a/6373148-blank.png' } };
const BEYOND = { id: 1, name: 'Batman Beyond', start_year: '2016', count_of_issues: 50 };

async function load() {
  const cv = await import('../src/lib/comicvine');
  return cv;
}
const reset = async (o: { key?: string | null; gapMs?: number } = {}) => {
  const cv = await load();
  calls.length = 0;
  answer = () => ({ body: { status_code: 1, error: 'OK', results: [] } });
  cv.configureComicVine({ fetch: fakeFetch, gapMs: o.gapMs ?? 0, key: o.key === undefined ? 'test-key' : o.key });
  return cv;
};

// Reintroduce by sending without a key check (dropping the `if (!key)` in get()): "no key sends nothing" sees a request.
test('no key sends nothing', async () => {
  const cv = await reset({ key: null });
  await assert.rejects(cv.searchComicVineVolumes('Saga'), (e: any) => e instanceof cv.ComicVineError && e.reason === 'no_key');
  assert.equal(calls.length, 0, 'a request went out without a key');
  assert.deepEqual(await cv.comicVineKeyStatus(), { set: false, from: null });
});

// Reintroduce by dropping the user-agent header or field_list: the request assertions fail; by dropping cleanDescription
// in volumeOf: the description keeps its tags.
test('a search sends the key, our User-Agent and a timeout, and answers plain volumes', async () => {
  const cv = await reset();
  answer = () => ({ body: { status_code: 1, error: 'OK', results: [SAGA, BATMAN_2016, { id: 'x', name: '' }] } });
  const got = await cv.searchComicVineVolumes('Saga');
  assert.equal(calls.length, 1);
  const c = calls[0];
  assert.equal(c.url.pathname.replace(/^.*\/api/, ''), '/search/');
  assert.equal(c.url.searchParams.get('api_key'), 'test-key');
  assert.equal(c.url.searchParams.get('format'), 'json');
  assert.equal(c.url.searchParams.get('resources'), 'volume');
  assert.equal(c.url.searchParams.get('query'), 'Saga');
  assert.match(c.url.searchParams.get('field_list') ?? '', /description/);
  assert.equal(c.headers['user-agent'], 'Uchiyomi', 'ComicVine refuses default agents; ours must be generic');
  assert.ok(c.signal instanceof AbortSignal, 'a request without a timeout can hang the nightly');
  assert.equal(got.length, 2, 'a result with no name or a bad id was kept');
  assert.deepEqual(got[0], {
    id: '43350', name: 'Saga', aliases: ['Saga of Alana'], startYear: 2012, publisher: 'Image',
    cover: 'https://comicvine.gamespot.com/a/uploads/original/saga.jpg', thumb: 'https://comicvine.gamespot.com/a/uploads/small/saga.jpg',
    issueCount: 66, siteUrl: 'https://comicvine.gamespot.com/saga/4050-43350/',
    description: 'The epic of Alana & Marko. Collected Vol 1',
  });
  assert.equal(got[1].cover, null, "ComicVine's blank placeholder was taken for a cover");
});

// Reintroduce by returning `list` unsorted: the 2016 volume is not first.
test('a known year puts the volumes that started then first, dropping none', async () => {
  const cv = await reset();
  answer = () => ({ body: { status_code: 1, error: 'OK', results: [BATMAN_2011, BEYOND, BATMAN_2016] } });
  const got = await cv.searchComicVineVolumes('Batman', 2016);
  assert.deepEqual(got.map((v) => v.id), ['1', '91273', '42721']);
});

// Reintroduce by not caching (dropping the cache.get hit): the repeat makes a second request.
test('answers are cached: the same search twice is one request, and the key is not part of the cache key', async () => {
  const cv = await reset();
  answer = () => ({ body: { status_code: 1, error: 'OK', results: [SAGA] } });
  await cv.searchComicVineVolumes('Saga');
  await cv.searchComicVineVolumes('Saga');
  assert.equal(calls.length, 1, 'a repeated search asked ComicVine again');
  await cv.searchComicVineVolumes('Saga Deluxe');
  assert.equal(calls.length, 2);
  // A failed answer is not cached.
  answer = () => ({ status: 502, body: { status_code: 0, error: 'nope' } });
  await assert.rejects(cv.searchComicVineVolumes('Other'));
  answer = () => ({ body: { status_code: 1, error: 'OK', results: [] } });
  assert.deepEqual(await cv.searchComicVineVolumes('Other'), []);
  assert.equal(calls.length, 4, 'a failure was cached');
});

// Reintroduce by dropping the blockedUntil set on a 420: the next search asks again at once.
test('a 420 rests the resource for an hour, and other resources are not affected', async () => {
  const cv = await reset();
  answer = () => ({ status: 420, body: { status_code: 107, error: 'Rate limit exceeded' } });
  await assert.rejects(cv.searchComicVineVolumes('Saga'), (e: any) => e.reason === 'rate_limited');
  answer = () => ({ body: { status_code: 1, error: 'OK', results: [] } });
  await assert.rejects(cv.searchComicVineVolumes('Other'), (e: any) => e.reason === 'rate_limited');
  assert.equal(calls.length, 1, 'a resting resource was asked again');
  answer = () => ({ body: { status_code: 1, error: 'OK', results: SAGA } });
  assert.equal((await cv.fetchComicVineVolume('43350')).name, 'Saga', 'the volume resource rested with the search one');
  assert.equal(calls.length, 2);
});

// Reintroduce by checking the window AFTER pushing, or not at all: the request past the cap goes out.
test('at most HOURLY_CAP requests a resource an hour, counted before each goes', async () => {
  const cv = await reset();
  for (let i = 0; i < cv.HOURLY_CAP; i++) await cv.searchComicVineVolumes(`q${i}`);
  assert.equal(calls.length, cv.HOURLY_CAP);
  await assert.rejects(cv.searchComicVineVolumes('one more'), (e: any) => e.reason === 'rate_limited');
  assert.equal(calls.length, cv.HOURLY_CAP, 'a request past the cap went out');
  // A cached answer costs nothing, so it is still served.
  assert.deepEqual(await cv.searchComicVineVolumes('q0'), []);
});

// Reintroduce by running requests side by side (no `chain`), or with no wait for the gap: the two land together.
test('requests go one at a time, a gap apart', async () => {
  const cv = await reset({ gapMs: 120 });
  const at: number[] = [];
  answer = () => { at.push(Date.now()); return { body: { status_code: 1, error: 'OK', results: [] } }; };
  await Promise.all([cv.searchComicVineVolumes('a'), cv.searchComicVineVolumes('b'), cv.fetchComicVineVolume('5').catch(() => null)]);
  assert.equal(at.length, 3);
  for (let i = 1; i < at.length; i++) assert.ok(at[i] - at[i - 1] >= 110, `requests ${i - 1} and ${i} were ${at[i] - at[i - 1]} ms apart`);
});

// Reintroduce by treating status_code 100 as unavailable: the reason reads otherwise and Settings cannot say "refused".
test('a volume by id, and what ComicVine refusing looks like', async () => {
  const cv = await reset();
  answer = () => ({ body: { status_code: 1, error: 'OK', results: SAGA } });
  const v = await cv.fetchComicVineVolume('43350');
  assert.match(calls[0].url.pathname, /\/volume\/4050-43350\/$/);
  assert.equal(v.publisher, 'Image');
  await assert.rejects(cv.fetchComicVineVolume('../search'), (e: any) => e.reason === 'not_found');
  assert.equal(calls.length, 1, 'a malformed id was sent');
  answer = () => ({ status: 401, body: { status_code: 100, error: 'Invalid API Key' } });
  await assert.rejects(cv.fetchComicVineVolume('1'), (e: any) => e.reason === 'bad_key');
  answer = () => ({ body: { status_code: 101, error: 'Object Not Found' } });
  await assert.rejects(cv.fetchComicVineVolume('2'), (e: any) => e.reason === 'not_found');
  const cv2 = await reset();
  cv2.configureComicVine({ fetch: (async () => { throw new Error('timed out'); }) as any, gapMs: 0, key: 'k' });
  await assert.rejects(cv2.fetchComicVineVolume('3'), (e: any) => e.reason === 'unavailable');
});

// Reintroduce "take the first named one" in pickVolume: "two volumes of one name and no year is no match" fails.
test('pickVolume: named as the series, the year decides, and two candidates are no answer', async () => {
  const cv = await reset();
  const vols = [BATMAN_2011, BEYOND, BATMAN_2016, SAGA].map((r) => cv.volumeOf(r)!);
  assert.equal(cv.pickVolume(['Batman (2016)'], 2016, vols)?.id, '91273', 'the year did not choose');
  assert.equal(cv.pickVolume(['Batman'], null, vols), null, 'two volumes of one name and no year is no match');
  assert.equal(cv.pickVolume(['Batman'], 1999, vols), null, 'a year no volume started in matched one anyway');
  assert.equal(cv.pickVolume(['Saga'], null, vols)?.id, '43350');
  assert.equal(cv.pickVolume(['Saga of Alana'], null, vols)?.id, '43350', 'an alias is a name the volume goes by');
  assert.equal(cv.pickVolume(['Batman Beyond Unlimited'], 2016, vols), null, 'containment is not a match');
  assert.equal(cv.yearOf(['Batman', 'Batman (2016) (Digital)']), 2016);
  assert.equal(cv.yearOf(['Batman 2016']), null, 'only a bracketed year is a year');
  assert.equal(cv.searchName('Batman (2016) [Zone-Empire]'), 'Batman');
});

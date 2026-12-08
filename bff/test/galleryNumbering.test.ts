// A listing the adapter marked GALLERY is added as posting order (#294): its 1..n, or the 0 every part was posted as,
// are a position, not a number the source chose, so they belong in series_post_numbers where a deleted part leaves a
// hole instead of renumbering every later chapter. Pure: no database, no network. What the mark does NOT do -- renumber
// a series a library already holds, or mark one row -- is galleryNumbering.int.test.ts.
//
// env.ts validates DATABASE_URL on load (lib/numbering.ts imports it), so the module is imported after the
// environment is set -- a static import is hoisted above these assignments. Nothing here connects.
process.env.DATABASE_URL ||= 'postgres://unused:unused@127.0.0.1:1/unused';
process.env.JWT_SECRET ||= 'test-secret-at-least-16-chars';
import test from 'node:test';
import assert from 'node:assert/strict';
import { GALLERY, galleryOf, type SourceChapter } from '../src/lib/sources/types';

let numberingFor: typeof import('../src/lib/numbering').numberingFor;
test.before(async () => { ({ numberingFor } = await import('../src/lib/numbering')); });

const row = (sourceId: string, number: number, order: number): SourceChapter =>
  ({ sourceId, number, order, title: `Chapter ${number}`, pages: 4 });

const gallery = (rows: SourceChapter[]): SourceChapter[] =>
  Object.defineProperty(rows, GALLERY, { value: true }) as SourceChapter[];

test('a gallery is added by posting order, so its numbers are stored and a deleted part leaves a hole', () => {
  const raw = gallery([row('c', 3, 3), row('a', 1, 1), row('b', 2, 2)]);
  assert.equal(galleryOf(raw), true);
  const n = numberingFor(raw, 'auto');
  assert.equal(n.applied, 'posting_order');
  assert.deepEqual(n.chapters.map((c) => [c.sourceId, c.number]), [['a', 1], ['b', 2], ['c', 3]]);
  assert.deepEqual(n.assignment?.rows.map((r) => [r.postId, r.number]), [['a', 1], ['b', 2], ['c', 3]]);
  // The same listing without the mark is the source's numbers, untouched.
  const plain = numberingFor([row('c', 3, 3), row('a', 1, 1), row('b', 2, 2)], 'auto');
  assert.equal(plain.applied, 'source');
  assert.deepEqual(plain.chapters.map((c) => c.number), [3, 1, 2]);
});

test('a gallery whose parts were all posted as 0 is numbered 1..n by posting order, each unnamed part named for its number', () => {
  // The adapter leaves the 0s (lib/sources/suwayomi/sources.ts): numbering them is the add's, which knows whether a
  // library already holds the series at 0. Reintroduce by returning `numbered` from galleryNames: every part reads
  // "Chapter 0", on chapter 1, 2 and 3.
  const zero = (sourceId: string, order: number, title = 'Chapter 0'): SourceChapter => ({ sourceId, number: 0, order, title, pages: 4 });
  const raw = gallery([zero('c', 3), zero('a', 1), zero('b', 2, 'Afterword')]);
  const n = numberingFor(raw, 'auto');
  assert.equal(n.applied, 'posting_order');
  assert.deepEqual(n.chapters.map((c) => [c.sourceId, c.number, c.sourceNumber, c.title]),
    [['a', 1, 0, 'Chapter 1'], ['b', 2, 0, 'Afterword'], ['c', 3, 0, 'Chapter 3']]);
  // What is stored keeps the source's own title: a post is found again by it (lib/postingOrder.ts titleDayKey).
  assert.deepEqual(n.assignment?.rows.map((r) => [r.postId, r.number, r.title]), [['a', 1, 'Chapter 0'], ['b', 2, 'Afterword'], ['c', 3, 'Chapter 0']]);
  // Without the mark, nothing is renamed and nothing is renumbered: one chapter 0, as the source says.
  const plain = numberingFor([zero('c', 3), zero('a', 1)], 'auto');
  assert.equal(plain.applied, 'source');
  assert.deepEqual(plain.chapters.map((c) => [c.number, c.title]), [[0, 'Chapter 0'], [0, 'Chapter 0']]);
  // Asked for posting order by a person, an unmarked listing keeps its titles: only a gallery's unnamed parts move.
  assert.deepEqual(numberingFor([zero('c', 3), zero('a', 1)], 'posting_order').chapters.map((c) => c.title), ['Chapter 0', 'Chapter 0']);
});

test('the gallery mark survives only on a non-empty listing, and an asked-for numbering still wins', () => {
  assert.equal(numberingFor(gallery([]), 'auto').applied, 'source');
  assert.equal(numberingFor(gallery([row('a', 1, 1)]), 'posting_order').applied, 'posting_order');
  // An admin asking for the source's numbers gets them, gallery or not.
  assert.equal(numberingFor(gallery([row('a', 1, 1), row('b', 2, 2)]), 'source').applied, 'source');
});

// #491: Discover -> Sources -> Newest stopped at page 5 for every source. The page held `page < 5` in `canPage` and
// `Math.min(5, p + 1)` in its IntersectionObserver, though the API has no such cap. Now the wall keeps paging while any
// source shown brings rows not already on it, and stops once every one answers a page with nothing new -- with a safety
// ceiling of WALL_MAX_PAGES. The rule runs here on a simulated wall; the page's wiring is read from source, as
// v580Discover.test.ts reads its own.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'fs';
import { join } from 'path';
import { answeredPage, wallHasMore, WALL_MAX_PAGES } from '../lib/sourceGroups';

const ROOT = join(__dirname, '..');
const code = (src: string): string => src.replace(/\{\/\*[\s\S]*?\*\/\}/g, '').replace(/\/\*[\s\S]*?\*\//g, '')
  .split('\n').filter((l) => !l.trim().startsWith('//')).join('\n');
const PAGE = code(readFileSync(join(ROOT, 'app', 'discover', 'page.tsx'), 'utf8'));

/**
 * The wall as the page runs it: every source answers the page being fetched, a settle records the page in `upTo` and,
 * when it brought a row not seen before, in `grew`; the next page starts once all have answered and the rule allows.
 * `rowsOf(source, page)` is what that source's API answers. Returns the pages fetched.
 */
function scroll(keys: string[], rowsOf: (k: string, page: number) => string[], hardStop = 500): number {
  const upTo: Record<string, number> = {};
  const grew: Record<string, number> = {};
  const seen: Record<string, Set<string>> = {};
  let page = 1;
  for (let guard = 0; guard < hardStop; guard++) {
    for (const k of keys) {
      const s = (seen[k] ??= new Set());
      let brought = false;
      for (const r of rowsOf(k, page)) if (!s.has(r)) { s.add(r); brought = true; }
      upTo[k] = page;
      if (brought) grew[k] = page;
    }
    const canPage = answeredPage(keys, upTo, page) >= keys.length && wallHasMore(keys, grew, page);
    if (!canPage) return page;
    page = Math.min(WALL_MAX_PAGES, page + 1);
  }
  throw new Error('the wall never stopped asking');
}

const rows = (k: string, page: number, n = 20) => Array.from({ length: n }, (_, i) => `${k}:${page}:${i}`);

test('the Newest wall pages past five while a source still brings new rows (#491)', () => {
  // Reintroduce `page < 5` in canPage (or `Math.min(5, p + 1)`): a source with twelve pages stops at five.
  const pages = scroll(['newest:a', 'newest:b'], (k, p) => (k === 'newest:a' ? (p <= 12 ? rows(k, p) : []) : (p <= 3 ? rows(k, p) : [])));
  assert.equal(pages, 13, 'the wall did not keep paging the source that still had rows, then stop on its empty page');
  assert.ok(WALL_MAX_PAGES >= 50, 'the ceiling is lower than the 50 pages asked for');
});

test('the wall stops when every source answers empty or only with rows already shown -- no endless loop', () => {
  // A source whose API repeats its last page forever (rows already on the wall) must not page on for ever.
  const repeats = scroll(['newest:a'], (k, p) => rows(k, Math.min(p, 4)));
  assert.equal(repeats, 5, 'a page of only rows already shown did not end the wall');
  const empty = scroll(['newest:a', 'newest:b'], () => []);
  assert.equal(empty, 1, 'an empty first page from every source did not end the wall');
  // And an API that never runs out stops at the ceiling.
  assert.equal(scroll(['newest:a'], (k, p) => rows(k, p)), WALL_MAX_PAGES, 'an endless source is not held to the ceiling');
});

test('the page runs that rule, with no fixed five left in it', () => {
  assert.doesNotMatch(PAGE, /page < 5\b/, 'canPage still stops at page five');
  assert.doesNotMatch(PAGE, /Math\.min\(5, p \+ 1\)/, 'the observer still holds the wall to page five');
  assert.match(PAGE, /setPage\(\(p\) => Math\.min\(WALL_MAX_PAGES, p \+ 1\)\)/);
  assert.match(PAGE, /&& wallHasMore\(\(selected \? \[selected\] : budget\.map\(\(s\) => s\.id\)\)\.map\(kOf\), grew, page\);/,
    'canPage does not ask whether a source shown still brings new rows');
  assert.match(PAGE, /if \(ok && brought\) setGrew\(\(prev\) => \(\(prev\[id\] \?\? 0\) >= at \? prev : \{ \.\.\.prev, \[id\]: at \}\)\);/,
    'a settle does not record the page on which its source brought something new');
});

// Admin → Art's picker after a change that takes its series out of the chip on screen (#471 made the gallery one chip,
// one page at a time). Read from source, like memberDefaults.test.ts, plus the pure helper.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'fs';
import { join } from 'path';

import { afterArtChange } from '../lib/artReview';

const read = (p: string) => readFileSync(join(__dirname, '..', p), 'utf8');
/** The file with its comments removed, so a comment that names the old code does not fail the scan. */
const code = (src: string): string =>
  src.replace(/\/\*[\s\S]*?\*\//g, '').split('\n').filter((l) => !l.trim().startsWith('//')).join('\n');

const bare = { id: 's1', override_banner: false, override_cover: false, first_page: false };

test('each change sets the flags the server stores for it', () => {
  // As PUT /api/admin/series/:id/art writes series_overrides: a link or the first page into one column, a reset clears it.
  assert.deepEqual(afterArtChange(bare, 'banner'), { ...bare, override_banner: true });
  assert.deepEqual(afterArtChange(bare, 'first_page'), { ...bare, override_cover: true, first_page: true });
  const firstPage = afterArtChange(bare, 'first_page');
  assert.deepEqual(afterArtChange(firstPage, 'cover'), { ...bare, override_cover: true }, 'a link chosen as the cover still reads as the first page');
  assert.deepEqual(afterArtChange(firstPage, 'reset_cover'), bare, 'a reset cover still reads as the first page');
  assert.deepEqual(afterArtChange({ ...bare, override_banner: true }, 'reset_banner'), bare);
  // Only the flags: the rest of the row is the picker's as it was.
  assert.equal(afterArtChange({ ...bare, title: 'Walk Tale' }, 'banner').title, 'Walk Tale');
});

test('the picker keeps what it just did when the gallery no longer has the series', () => {
  // A banner chosen under Missing banner takes the series off that chip, the refetched page has no row for it, and the
  // picker fell back to the row as it was when it opened: no Reset banner to auto for the banner just set, Use the first
  // page still offered after it was used. Reintroduce by dropping the `setOpen(... afterArtChange ...)` from onApplied, or
  // by calling `onApplied()` without the change: this fails.
  const page = code(read('app/admin/page.tsx'));
  const review = page.slice(page.indexOf('function ArtReview('), page.indexOf('function ArtPicker('));
  const picker = page.slice(page.indexOf('function ArtPicker('), page.indexOf('function Tasks('));
  assert.match(review, /<ArtPicker row=\{rows\.find\(\(r\) => r\.id === open\.id\) \?\? open\}/);
  assert.match(review, /onApplied=\{\(change\) => \{\s*setOpen\(\(o\) => \(o \? afterArtChange\(o, change\) : o\)\);/,
    'the open row is not told what the picker changed: once the series leaves the chip the picker shows it as it was');
  assert.match(picker, /onApplied: \(change: ArtChange\) => void/);
  assert.doesNotMatch(picker, /onApplied\(\)/, 'a change reaches the gallery without saying what it was');
  assert.equal((picker.match(/onApplied\(/g) || []).length, 3, 'apply, reset and Use the first page each report their change');
});

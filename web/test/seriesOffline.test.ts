import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { OfflineChapter } from '../lib/downloads';
import { savedChapterBook } from '../lib/savedChapterBook';
import { chapterLabel, chapterName } from '../lib/format';
import { deviceSeries } from '../lib/deviceLibrary';
import { ALL_GROUPS, matchesGroup } from '../lib/groupFilter';

const copy: OfflineChapter = {
  key: 'u:b', bookId: 'b', userId: 'u', seriesId: 's', seriesTitle: 'Series',
  title: 'Chapter 3', number: '3', savedAt: 1, pageCount: 8, totalBytes: 1, pages: [],
};

test('local series rows use the saved title, progress, credits and display number', () => {
  const chapter = { ...copy, number: '3–5', numberSort: 3.1, chapterTitle: 'Homecoming',
    releaseDate: '2025-04-18', scanlator: 'A & B', lastPage: 5, lastPageAt: 10,
    pages: [{ number: 2, width: null, height: null, missing: true as const }] };
  const book = savedChapterBook(chapter);
  assert.equal(book.id, copy.bookId);
  assert.equal(book.number, 3.1);
  assert.equal(chapterLabel(book), 'Ch. 3–5');
  assert.equal(chapterName(book), 'Homecoming');
  assert.equal(book.metadata.releaseDate, chapter.releaseDate);
  assert.equal(book.media.pagesCount, 8);
  assert.deepEqual(book.readProgress, { page: 5, completed: false });
  assert.deepEqual(book.missingPages, [2]);
  assert.equal(matchesGroup(book, 'B'), true);
  assert.equal(matchesGroup(book, 'C'), false);
});

test('older copies still open from the same rows and resume the same chapter in either order', () => {
  const extra = { ...copy, bookId: 'c', title: 'Chapter 4', number: '4', lastPage: 4, lastPageAt: 1 };
  for (const asc of [true, false]) {
    const [series] = deviceSeries([copy, extra], copy.userId, asc);
    const rows = series.chapters.map(savedChapterBook);
    assert.equal(series.resume?.bookId, 'c');
    assert.deepEqual(rows.map(chapterLabel), asc ? ['Ch. 3', 'Ch. 4'] : ['Ch. 4', 'Ch. 3']);
    assert.ok(rows.every(b => matchesGroup(b, ALL_GROUPS)));
    assert.equal(chapterName(rows[0]), '');
  }
});

test('offline series keep server hooks unmounted and disable actions that require them', () => {
  const page = readFileSync(join(__dirname, '..', 'app/series/page.tsx'), 'utf8');
  const entry = page.slice(page.indexOf('function SeriesEntry()'), page.indexOf('function OfflineSeries('));
  assert.match(entry, /JSON.stringify\(\[user\?\.id, id\]\)/);
  assert.match(entry, /if \(offline\) return user \? <OfflineSeries key=\{key\}[\s\S]*return <ConnectedSeries key=\{key\}/);
  assert.match(entry, /if \(owner && onDevice && missing\)[\s\S]*return <OfflineSeries [\s\S]*return <SeriesInner /);
  const saved = page.slice(page.indexOf('function OfflineSeries('));
  assert.match(saved, /listSeriesDownloads\(id, owner\)/);
  assert.doesNotMatch(saved, /\b(?:api|fetch|seriesQuery|seriesBooksQuery)\(/);
  assert.match(saved, /<ChapterRow [^>]*localCopy=\{copy\}/);
  assert.match(page, /<Link href=\{deviceReaderHref\(book.id\)\} prefetch=\{false\}/);
  assert.match(page, /disabled=\{!markAllRead\}/);
  assert.match(page, /disabled=\{!toggleSelect\}/);
  assert.match(page, /disabled=\{!onMark\}/);
});

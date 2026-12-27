import test from 'node:test';
import assert from 'node:assert/strict';
import type { OfflineChapter } from '../lib/downloads';
import { offlineContinue, offlineProgress, orderOfflineChapters } from '../lib/offlineReading';

function chapter(number: string, progress: Partial<OfflineChapter> = {}): OfflineChapter {
  return {
    key: 'reader:' + number, userId: 'reader', seriesId: 'series', seriesTitle: 'Series',
    bookId: number, title: 'Chapter ' + number, number, pages: [], pageCount: 10,
    savedAt: 1, totalBytes: 100, ...progress,
  };
}

test('download completion time cannot reorder ranges, decimals, specials or duplicate numbers', () => {
  const sequence = ['0', '1', '2.25', '2.5', '3–6', '10', 'Special 2', 'Special 10'];
  const saved = sequence.map((n, i) => chapter(n, { savedAt: i })).reverse();
  assert.deepEqual(orderOfflineChapters(saved).map(c => c.number), sequence);
  assert.deepEqual(orderOfflineChapters(saved, false), saved);
  assert.deepEqual(saved.map(c => c.number), [...sequence].reverse());
  const special = chapter('Bonus', { numberSort: 1.5 });
  assert.deepEqual(orderOfflineChapters([chapter('2'), special, chapter('1')]).map(c => c.number), ['1', 'Bonus', '2']);
  const duplicate = [chapter('2', { bookId: 'z' }), chapter('2', { bookId: 'a' })];
  assert.deepEqual(orderOfflineChapters(duplicate).map(c => c.bookId), ['a', 'z']);
});

test('a saved catalog sort key puts named extras between chapters without changing display labels', () => {
  const chapters = [chapter('2'), chapter('Prologue', { numberSort: 0 }), chapter('1', { lastCompleted: true }),
    chapter('Bonus', { numberSort: 1.5 }), chapter('3', { numberSort: NaN })];
  assert.deepEqual(orderOfflineChapters(chapters).map(c => c.number), ['Prologue', '1', 'Bonus', '2', '3']);
  assert.equal(offlineContinue(chapters)?.bookId, 'Bonus');
});

test('the collapsed shortcut resumes the most recently read unfinished chapter even with newest listed first', () => {
  const earlier = chapter('10', { lastPage: 1, lastPageAt: 1 });
  const latest = chapter('2.5', { lastPage: 3, lastPageAt: 2 });
  const finished = chapter('1', { lastCompleted: true, lastPageAt: 3 });
  assert.deepEqual(offlineContinue([earlier, latest, finished]), {
    bookId: '2.5', label: 'Continue · Ch. 2.5', caption: 'page 3 of 10',
  });
  assert.equal(offlineProgress(latest), 'page 3 of 10');
  assert.equal(offlineProgress(finished), 'Finished');
  assert.equal(offlineProgress(chapter('4')), '');
});

test('start, next and reread point only to saved chapters in reading order', () => {
  const complete = { lastCompleted: true };
  assert.equal(offlineContinue([]), null);
  assert.deepEqual(offlineContinue([chapter('11'), chapter('3–6')]), {
    bookId: '3–6', label: 'Start reading', caption: 'Ch. 3–6',
  });
  assert.deepEqual(offlineContinue([chapter('11'), chapter('3–6', complete)]), {
    bookId: '11', label: 'Next · Ch. 11', caption: '',
  });
  assert.deepEqual(offlineContinue([chapter('11', complete), chapter('3–6', complete)]), {
    bookId: '3–6', label: 'Read again', caption: 'Ch. 3–6',
  });
});

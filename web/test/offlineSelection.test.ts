import test from 'node:test';
import assert from 'node:assert/strict';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { OfflineSelectionSheet } from '../components/OfflineSelectionSheet';
import { continueChoice } from '../lib/continueLabel';
import { chaptersToSave, savedOfflineSelection, rememberOfflineSelection, type OfflineRange } from '../lib/offlineSelection';
import type { Book } from '../lib/types';

const chapter = (n: number, properties: Partial<Book> = {}): Book => ({
  id: String(n), seriesId: 's', seriesTitle: 'Series', name: 'Chapter ' + n, number: n,
  metadata: {}, media: { pagesCount: 18 }, ...properties,
});
const read = { readProgress: { completed: true, page: 18 } };
const partial = { readProgress: { completed: false, page: 8 } };

function pick(books: Book[], range: OfflineRange, count = 10, saved: string[] = [], queued: string[] = []) {
  const reading = continueChoice(books, book => !book.pruned || saved.includes(book.id));
  return chaptersToSave(books, reading, new Set(saved), new Set(queued), { range, count }).map(b => b.id);
}

test('Next starts at Continue, includes the current chapter and follows reading order in either display order', () => {
  // Reintroduce by slicing the display order instead of inReadingOrder in chaptersToSave: the reversed list picks
  // different chapters for Next.
  const books = [chapter(1, read), chapter(2, partial), chapter(5, { metadata: { numberSort: 2.5 } }), chapter(3)];
  assert.deepEqual(pick(books, 'next', 2), ['2', '5']);
  assert.deepEqual(pick([...books].reverse(), 'next', 2), ['2', '5']);
  assert.deepEqual(pick(books, 'first', 2), ['1', '2']);
  assert.deepEqual(pick(books, 'unread'), ['2', '5', '3']);
  assert.deepEqual(pick(books, 'all'), ['1', '2', '5', '3']);
});

test('saved and queued chapters count toward a range, and unavailable copies never enter the queue', () => {
  // Reintroduce by excluding saved and queued chapters before slicing the range: Next no longer finds its starting
  // chapter and 'next' 3 returns [] instead of ['5'].
  const books = [chapter(1, read), chapter(2, { pruned: true }), chapter(3), chapter(4), chapter(5)];
  assert.deepEqual(pick(books, 'next', 2, ['3'], ['4']), []);
  assert.deepEqual(pick(books, 'next', 3, ['3'], ['4']), ['5']);
  assert.deepEqual(pick(books, 'first', 2, ['1']), ['3']);
  assert.deepEqual(pick(books, 'all', 10, ['1'], ['4']), ['3', '5']);
  assert.deepEqual(pick([chapter(1, { ...partial, pruned: true }), chapter(2)], 'next', 1, ['1']), []);
});

test('finished series can still be saved explicitly, and bad ranges cannot queue a batch', () => {
  // Reintroduce by dropping the `Number.isSafeInteger(count) && count >= 1` guard: a count of 1.5 or Infinity queues
  // chapters.
  const books = [chapter(1, read), chapter(2, read)];
  assert.deepEqual(pick(books, 'next'), []);
  assert.deepEqual(pick(books, 'unread'), []);
  assert.deepEqual(pick(books, 'first', 1), ['1']);
  assert.deepEqual(pick(books, 'all'), ['1', '2']);
  for (const count of [0, -1, 1.5, NaN, Infinity]) {
    assert.deepEqual(pick(books, 'first', count), []);
    assert.deepEqual(pick([chapter(1)], 'next', count), []);
  }
});

test('manual saves use only selected, available chapters in reading order even if the queue changes', () => {
  // Reintroduce by mapping `picked` directly instead of filtering the reading-ordered list: the order is ['5', '1']
  // and the 'missing' id is queued.
  const books = [chapter(5), chapter(4, { pruned: true }), chapter(3), chapter(2), chapter(1, read)];
  const reading = continueChoice(books, () => true);
  const manual = (ids: string[], saved: string[] = [], queued: string[] = []) =>
    chaptersToSave(books, reading, new Set(saved), new Set(queued), { range: 'manual', picked: new Set(ids) }).map(b => b.id);
  assert.deepEqual(manual([]), []);
  assert.deepEqual(manual(['5', '1', '5', 'missing']), ['1', '5']);
  assert.deepEqual(manual(['1', '2', '3', '4', '5'], ['2'], ['3']), ['1', '5']);
  assert.deepEqual(manual(['1', '5'], ['1'], ['5']), []);
});

test('the initial sheet previews the new chapter count and offers manual selection without submitting', () => {
  // Reintroduce by opening the sheet on manual selection, or dropping a preset: the four offline-range radios, the
  // count editor or the 'Starting with Ch. 3' preview are missing.
  const books = [chapter(1, read), chapter(2), chapter(3)];
  const html = renderToStaticMarkup(createElement(OfflineSelectionSheet, {
    title: 'Title', books, reading: continueChoice(books, () => true), saved: new Set(['2']), queued: new Set<string>(),
    onSave: async () => assert.fail('submitted while opening'), ascending: true, onClose: () => {},
  }));
  assert.match(html, /role="dialog" aria-modal="true" aria-label="Save offline"/);
  assert.equal((html.match(/name="offline-range"/g) ?? []).length, 4);
  assert.equal((html.match(/id="offline-count"/g) ?? []).length, 1);
  for (const label of ['Next 10 chapters', 'First 10 chapters', 'All unread', 'All chapters', 'Choose chapters', 'Starting with Ch. 3', 'Save 1 chapter']) {
    assert.ok(html.includes(label), label);
  }
});

test('preferences remember both counts, migrate the shared count and handle unavailable storage', () => {
  // Reintroduce by letting savedOfflineSelection throw when localStorage is blocked, or dropping the `value.count`
  // migration: the last assertions or the 'first' 7/7 case fail.
  const before = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  let value = 'invalid';
  try {
    Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: {
      getItem: () => value, setItem: (_: string, v: string) => { value = v; },
    }});
    const defaults = { range: 'next', next: 10, first: 10 };
    assert.deepEqual(savedOfflineSelection(), defaults);
    value = '{"range":"first","count":7}';
    assert.deepEqual(savedOfflineSelection(), { range: 'first', next: 7, first: 7 });
    rememberOfflineSelection({ range: 'first', next: 3, first: 1 });
    assert.deepEqual(savedOfflineSelection(), { range: 'first', next: 3, first: 1 });
    const books = [chapter(1), chapter(2), chapter(3)];
    const html = renderToStaticMarkup(createElement(OfflineSelectionSheet, {
      title: 'Series', books, reading: continueChoice(books, () => true), saved: new Set<string>(), queued: new Set<string>(),
      onSave: async () => false, ascending: true, onClose: () => {},
    }));
    assert.match(html, /aria-label="Next 3 chapters"/);
    assert.match(html, /aria-label="First chapter"/);
    assert.match(html, /id="offline-count"[^>]*value="1"/);
    assert.ok(html.includes('Save 1 chapter'));
    value = '{"range":"all","count":-1}';
    assert.deepEqual(savedOfflineSelection(), defaults);
    value = '{"range":"next","next":2,"first":0}';
    assert.deepEqual(savedOfflineSelection(), defaults);
    Object.defineProperty(globalThis, 'localStorage', { configurable: true, get() { throw new Error('blocked'); } });
    assert.doesNotThrow(() => rememberOfflineSelection({ range: 'all', next: 3, first: 1 }));
    assert.deepEqual(savedOfflineSelection(), defaults);
  } finally {
    if (before) Object.defineProperty(globalThis, 'localStorage', before);
    else Reflect.deleteProperty(globalThis, 'localStorage');
  }
});

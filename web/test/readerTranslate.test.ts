// Translated pages (v0.85.0, lib/readerTranslate.ts): a page the server has translated is asked for with `tl` and its
// stamp, every other page exactly as before; the reader asks for a chapter from the page it is on and keeps asking only
// while the server has pages of it to do; the switch is per title, and shows only where the server offers it.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'fs';
import { join } from 'path';
import { aheadProgress, nextUnread, textMode, textQuery, translatedSrc, translating, type AheadStatus, type TranslateStatus } from '../lib/readerTranslate';

const read = (p: string) => readFileSync(join(__dirname, '..', p), 'utf8');
const st = (o: Partial<TranslateStatus> = {}): TranslateStatus => ({ available: true, problem: null, pages: {}, failed: [], pending: 0, ...o });

test('a translated page gets tl and its stamp; any other page keeps its address exactly', () => {
  assert.equal(translatedSrc('/img/books/b_1/page/3', 'pt-BR', '1760000000000'), '/img/books/b_1/page/3?tl=pt-BR&tv=1760000000000');
  assert.equal(translatedSrc('/img/books/b_1/page/3?fit=1080', 'en', '17'), '/img/books/b_1/page/3?fit=1080&tl=en&tv=17');
  // Reintroduce by adding tl whatever the stamp: every page not done yet is asked for at the translated address, and the
  // reader shows the original from an address that will never change to the translation.
  assert.equal(translatedSrc('/img/books/b_1/page/3', 'en', undefined), '/img/books/b_1/page/3');
});

test('"Translating… n/N" shows while the server still has pages of the chapter, and not after', () => {
  assert.deepEqual(translating(st({ pages: { 1: 'a', 2: 'b' }, pending: 3 }), 5), { done: 2, total: 5 });
  // Reintroduce by trusting `pending` alone: a chapter opened again says "Translating… 5/5" until the next answer.
  assert.equal(translating(st({ pages: { 1: 'a', 2: 'b', 3: 'c', 4: 'd', 5: 'e' }, pending: 1 }), 5), null, 'all there');
  assert.equal(translating(st({ pages: { 1: 'a' }, pending: 0 }), 5), null, 'finished, or stopped');
  assert.equal(translating(st({ available: false, pending: 2 }), 5), null, 'off');
  assert.equal(translating(undefined, 5), null, 'not asked');
});

test('the reader asks from the page it is on, polls only while pages wait, and shows a done page translated', () => {
  const page = read('app/reader/page.tsx');
  assert.match(page, /askTranslation\(activeChapter\.id, Math\.max\(1, pageInChapter\)\)/);
  // The next chapter once this one is done, from its first page.
  assert.match(page, /if \(!trOn \|\| !nextId \|\| !trHere \|\| trHere\.pending > 0\) return;\n\s+askTranslation\(nextId, 1\);/);
  // Reintroduce polling whatever the state: every open reader asks the server every 5 s for ever.
  assert.match(page, /const trPendingIds = trOn \? Object\.keys\(trStatus\)\.filter\(\(id\) => trStatus\[id\]\.pending > 0\)/);
  assert.match(page, /if \(document\.visibilityState !== 'visible'\) return;/);
  assert.match(page, /return translatedSrc\(src, trLang, trOn \? trStatus\[ch\.id\]\?\.pages\[flat\[i\]\.number\] : undefined, translateAll\);/);
  // The title's memory, like the spread shift.
  assert.match(page, /setTranslate\(memory\.translate === true\);/);
  assert.match(page, /saveSeriesPrefs\(seriesId0, \{ translate: v \}\)/);
  assert.match(page, /onTranslate=\{trOffer\?\.available \? applyTranslate : undefined\}/);
});

test('the switch shows only where the server offers it, and Admin → Settings offers the engine except on desktop', () => {
  assert.match(read('components/ReaderSettings.tsx'), /\{onTranslate && \(\n\s+<div className="py-3" data-reader-translate>/);
  assert.match(read('components/AdminSettings.tsx'), /\{!desktop && <TranslateRow \/>\}/);
  const row = read('components/TranslateSettings.tsx');
  // The admin sees what Download costs before pressing it, and the row is gone where the server cannot run it.
  assert.match(row, /if \(!st \|\| st\.state === 'unsupported'\) return null;/);
  assert.match(row, /\{ size: bytes\(st\.need\), memory: bytes\(st\.ram\) \}/);
});

// ---- #519 ----

test('#519: "Also translate text outside speech bubbles" asks for and shows its own translations; off, every address is as before', () => {
  // Reintroduce by dropping `tx=all`: the opt-in reader is shown the default mode's picture (or none at all).
  assert.equal(translatedSrc('/img/books/b_1/page/3', 'en', '17', true), '/img/books/b_1/page/3?tl=en&tx=all&tv=17');
  assert.equal(translatedSrc('/img/books/b_1/page/3', 'en', '17', false), '/img/books/b_1/page/3?tl=en&tv=17');
  assert.equal(translatedSrc('/img/books/b_1/page/3', 'en', undefined, true), '/img/books/b_1/page/3');
  // Reintroduce by always sending `text`: the default reader's requests change shape.
  assert.deepEqual([textMode(false), textQuery(false)], [{}, '']);
  assert.deepEqual([textMode(true), textQuery(true)], [{ text: 'all' }, '&text=all']);
  const page = read('app/reader/page.tsx');
  assert.match(page, /setTranslateAll\(memory\.translateAll === true\);/);
  assert.match(page, /json: \{ lang: trLang, from, \.\.\.textMode\(translateAll\) \}/);
  // A switch under Translate pages, and only while that is on.
  // Reintroduce by showing it always: a reader with translation off sees a switch that does nothing.
  assert.match(read('components/ReaderSettings.tsx'), /\{translate && onTranslateAll && \(/);
});

test('#519: the next unread chapters to translate ahead are the unread ones after the last read, in reading order', () => {
  const b = (number: number, completed = false, pruned = false) => ({ id: `b${number}`, number, pruned, readProgress: completed ? { completed } : null });
  // Chapter 2 was skipped long ago; reading is at 4. Reintroduce by taking every unread: chapter 2 comes first.
  assert.deepEqual(nextUnread([b(5), b(1, true), b(2), b(3, true), b(4, true), b(6), b(7)], 2).map((x) => x.number), [5, 6]);
  // A chapter whose file is gone has no pages to translate.
  assert.deepEqual(nextUnread([b(1, true), b(2, false, true), b(3)], 5).map((x) => x.number), [3]);
  // All read after the last: from the start of what is unread; nothing read yet: from chapter 1.
  assert.deepEqual(nextUnread([b(1), b(2, true)], 3).map((x) => x.number), [1]);
  assert.deepEqual(nextUnread([b(2), b(1)], 1).map((x) => x.number), [1]);
});

test('#519: the band counts the chapters still waiting and their pages, and offers Cancel only for ones the viewer may stop', () => {
  const s = (chapters: AheadStatus['chapters']): AheadStatus => ({ available: true, problem: null, chapters });
  assert.equal(aheadProgress(s([])), null, 'nothing waits: no band');
  assert.equal(aheadProgress({ ...s([{ id: 'a', number: 1, pages: 10, done: 2, waiting: 8, mine: true }]), available: false }), null);
  // Reintroduce by summing `waiting` instead of `done`: the ring runs backwards.
  assert.deepEqual(aheadProgress(s([
    { id: 'a', number: 1, pages: 10, done: 4, waiting: 6, mine: false },
    { id: 'b', number: 2, pages: 20, done: 0, waiting: 20, mine: true },
  ])), { chapters: 2, done: 4, total: 30, mine: true });
  assert.equal(aheadProgress(s([{ id: 'a', number: 1, pages: 10, done: 0, waiting: 10, mine: false }]))?.mine, false);
  // The series page: a chapter's menu, the select bar and More, each only while the server offers it.
  const series = read('app/series/page.tsx');
  assert.match(series, /onTranslate=\{ahead\.available && !b\.pruned && authStatus !== 'offline' \?/);
  assert.match(series, /\{ahead\.available && <button disabled=\{acting \|\| !translatable\.length\} onClick=\{bulkTranslate\}/);
  assert.match(series, /mayTranslate: ahead\.available && aheadUnread\.length > 0,/);
  // Reintroduce by not turning Translate pages on: a chapter translated ahead opens with its original pages.
  assert.match(read('components/TranslateAhead.tsx'), /saveSeriesPrefs\(seriesId, \{ translate: true \}\);/);
});

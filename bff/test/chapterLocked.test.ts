// Which errors are a site keeping a chapter locked (lib/chapterLocked.ts), and which only sound like it.
import test from 'node:test';
import assert from 'node:assert/strict';
import { isChapterLocked } from '../src/lib/chapterLocked';

test('an extension saying the chapter is locked is read as that', () => {
  for (const said of [
    // Verbatim from a Health row, obfuscated class names and all.
    'suwayomi: Exception while fetching data (/fetchChapterPages) : Chapter locked java.io.IOException: Chapter locked at eu.kanade.tachiyomi.a.a.a.v.a(Unknown Source)',
    'This chapter is locked', 'Episode is still locked', 'Locked chapter', 'Paid chapter unavailable', 'You need to purchase this chapter',
  ]) assert.equal(isChapterLocked(said), true, said);
});

test('a failure that only sounds like it stays a failure', () => {
  for (const said of [
    // The other row beside it: the extension could not read the site's answer. That is a broken chapter or extension.
    "suwayomi: Exception while fetching data (/fetchChapterPages) : Field 'images' is required for type with serial name 'eu.kanade.tachiyomi.multisrc.mangak.Initial'",
    'database is locked', 'no images downloaded (blocked?)', 'chapter blocked', 'HTTP error 403', 'no page urls', '', null, undefined,
  ]) assert.equal(isChapterLocked(said), false, String(said));
});

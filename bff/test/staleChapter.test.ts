// The engine's "no such chapter" (lib/sources/suwayomi/staleChapter.ts), told from an extension's own empty list.
import test from 'node:test';
import assert from 'node:assert/strict';
import { isStaleChapterId } from '../src/lib/sources/suwayomi/staleChapter';

const HEAD = 'suwayomi: Exception while fetching data (/fetchChapterPages) : Collection is empty.\r\n\r\njava.util.NoSuchElementException: Collection is empty.\n\tat kotlin.collections.CollectionsKt___CollectionsKt.first(_Collections.kt:209)\n\tat ';

test('an id the engine no longer has is read as that, in its own layout and as Health stores it', () => {
  const said = `${HEAD}suwayomi.tachidesk.manga.impl.chapter.ChapterForDownload.freshChapterEntry(ChapterForDownload.kt:209)\n\tat x.y`;
  assert.equal(isStaleChapterId(said), true);
  // Cut to 300 characters, as a stage note keeps it.
  assert.equal(isStaleChapterId(said.slice(0, 300)), true);
});

test("an extension's own empty list is the extension failing, though it uses the same words", () => {
  assert.equal(isStaleChapterId(`${HEAD}eu.kanade.tachiyomi.extension.en.site.Site.pageListParse(Site.kt:88)\n\tat suwayomi.tachidesk.manga.impl.chapter.ChapterForDownload.refreshChapterPageList(ChapterForDownload.kt:120)`), false);
  for (const other of ['suwayomi: Remote host terminated the handshake', 'suwayomi: HTTP error 500', 'no page urls', '', null, undefined]) {
    assert.equal(isStaleChapterId(other), false, String(other));
  }
});

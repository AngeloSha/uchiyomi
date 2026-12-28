// The engine no longer has the chapter Uchiyomi asked it for.
//
// The engine knows a chapter by an id of its own database, and each time it lists a series it deletes the rows of
// chapters whose address is no longer in the site's list (manga/impl/Chapter.kt). A site that changes its chapters'
// addresses therefore gives every one of them a new id, and an id kept from before finds nothing: "Collection is
// empty.", a NoSuchElementException out of ChapterForDownload.freshChapterEntry, thrown before the extension or the
// site is asked anything. It read as "the extension itself failed while listing pages", and three in a row made a
// working source one that is failing.
//
// Pure, and in a file of its own: the stage evidence (lib/sourceHealth.ts) and the completion pass (lib/partial.ts) ask it.

/**
 * Is this the engine saying it has no chapter by that id? By the function that looks the row up, never by the words
 * alone: an extension whose own list came up empty throws the very same "Collection is empty.", and that one is the
 * extension failing.
 */
export const isStaleChapterId = (error: string | null | undefined): boolean =>
  /NoSuchElementException[\s\S]*\bChapterForDownload\.freshChapterEntry\b/.test(error ?? '');

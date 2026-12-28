// A chapter its site keeps locked: sold, or in early access for paying readers until it opens to everyone.
//
// The site works, the source works, and the chapter is not broken: it is not free yet, and nothing an admin can press
// here changes that. An extension says so in an exception of its own ("Chapter locked java.io.IOException: Chapter
// locked at eu.kanade..."), which classify() (lib/sourceHealth.ts) files as nothing, so it read as a broken chapter:
// Health kept the source amber for weeks, a new finding with every chapter the site locked next, and three locked
// chapters in a row said the source was failing at its page lists.
//
// Pure, and in a file of its own: the ledger, the stage evidence and the migration all ask it.
const WORDS = '(?:locked|premium|paid)';
const LOCKED = new RegExp(
  // "Chapter locked", "This chapter is locked", "Episode is still locked"
  `\\b(?:chapter|episode)(?:\\s+(?:is|still|currently))*\\s+${WORDS}\\b`
  // "Locked chapter", "Paid chapter unavailable"
  + `|\\b${WORDS}\\s+(?:chapter|episode)\\b`
  // "You need to purchase this chapter"
  + '|\\b(?:purchase|buy)\\s+(?:this\\s+|the\\s+)?(?:chapter|episode)\\b', 'i');

/**
 * Is this error a site keeping a chapter locked? The word has to be said of a chapter: "database is locked" is the
 * engine's own trouble, and "blocked" is a refusal (classify() reads that one).
 */
export const isChapterLocked = (error: string | null | undefined): boolean => LOCKED.test(error ?? '');

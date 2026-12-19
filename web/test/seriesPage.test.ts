// The series page after v0.34.0 folded its sources, groups and versions behind one line and a sheet.
//
// Read from source rather than driven in a browser, like library.test.ts: the two things that went -- the
// "Who scanlates this" card that sat open between Start reading and the chapter list, and the `{n} versions`
// strip that unfolded bordered lines inside the list -- are exactly what a later "just show it inline"
// change would bring back, and nothing in the behavioural suite would notice a card reappearing.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'fs';
import { join } from 'path';

import { bookCountText } from '../lib/format';

const ROOT = join(__dirname, '..');
const read = (p: string) => readFileSync(join(ROOT, p), 'utf8');

/** The file with its comments removed, so a comment that names the old code does not fail the scan. */
const code = (src: string): string =>
  src.replace(/\/\*[\s\S]*?\*\//g, '').split('\n').filter((l) => !l.trim().startsWith('//')).join('\n');

test('the series page has no Who-scanlates card and no version strip', () => {
  // Reintroduce by re-adding a `VersionStrip` identifier to the page (a component of that name rendered
  // under a row), by recreating components/WhoScanlates.tsx, or by dropping the SourcesSheet import: the
  // owner's complaint was the card open by default and the pills on every row, and this is the guard.
  assert.equal(existsSync(join(ROOT, 'components/WhoScanlates.tsx')), false, 'components/WhoScanlates.tsx is back');
  const page = code(read('app/series/page.tsx'));
  assert.doesNotMatch(page, /\bVersionStrip\b/, 'the series page renders a VersionStrip again');
  assert.doesNotMatch(page, /\bVersionList\b/, 'the series page renders a VersionList again');
  assert.doesNotMatch(page, /\bWhoScanlates\b/, 'the series page mounts the Who scanlates this card again');
  assert.match(page, /import \{[^}]*\bSourcesSheet\b[^}]*\} from '@\/components\/SourcesSheet'/, 'the series page no longer imports SourcesSheet');
  assert.match(page, /<SourcesSheet\b/, 'SourcesSheet is imported but never mounted');
  assert.match(page, /<SupplyLine\b/, 'the supply line is not mounted');
});

test('every sheet the series page opens clears the phone bottom nav', () => {
  // ⚠️ `Sheet` pads for the reader by default, which has no nav; opened from this page the last rows of a
  // sheet sit under the bar (the library's filters sheet hit this first). Reintroduce by dropping
  // `overBottomNav` from any of the five: the patience footer, the last group chip, the last copy's Fetch or
  // More's Remove from library (v0.60.0, components/SeriesKeys.tsx) is under the nav at 390 px.
  for (const f of ['components/SourcesSheet.tsx', 'components/ChapterFilterSheet.tsx', 'components/ChapterVersionsSheet.tsx', 'components/SourcesExplainer.tsx', 'components/SeriesKeys.tsx']) {
    const src = code(read(f));
    assert.match(src, /<Sheet\b[^>]*\boverBottomNav\b/s, `${f} opens a Sheet without overBottomNav`);
  }
});

test('the {n} versions caption is text inside the row opener, never a nested button', () => {
  // A button inside the opener <button> is invalid DOM that browsers un-nest unpredictably (the v0.33 strip
  // sat outside the opener for exactly this reason). Reintroduce by rendering the caption's versions part
  // as a <button>: the check finds a button tag inside RowCaption.
  const page = code(read('app/series/page.tsx'));
  const start = page.indexOf('function RowCaption(');
  const end = page.indexOf('function ChapterRow(');
  assert.ok(start > 0 && end > start, 'RowCaption and ChapterRow are where the scan expects them');
  assert.doesNotMatch(page.slice(start, end), /<button/, 'RowCaption renders a button inside the row opener');
});

/**
 * The body of one `const name = ...` arrow in the page: from its first line to the next line at the
 * component body's indent (its own closing `};`, or the next statement for a one-liner). ⚠️ Not "up to the
 * next `const`": the first cut ran past toggleRun into the reset effect beneath it, which also calls
 * setPickedGhosts, and the guard below passed with the fix removed.
 */
const fn = (page: string, name: string): string => {
  const start = page.indexOf(`  const ${name} = `);
  assert.ok(start > 0, `${name} is where the scan expects it`);
  const rest = page.slice(start + 1);
  const end = rest.search(/\n  \S/);
  return rest.slice(0, end > 0 ? end : undefined);
};

test('Fetch all posts its chunks one after the other, each after the previous job has ended', () => {
  // ⚠️ The route answers 409 `busy` while the series' job runs and `startJob` returns when a job has
  // STARTED, so chunks posted back to back are chunks refused: a 500-chapter run fetched 300 and toasted an
  // error for the rest. Reintroduce by deleting the `await awaitJob(` line from postInChunks (post the next
  // chunk at once): "waits for the job between chunks" fails. Or by chunking inline with `slice(i, i + 300)`
  // instead of chunkNumbers: "cuts with the tested helper" fails.
  const page = code(read('app/series/page.tsx'));
  const body = fn(page, 'postInChunks');
  assert.match(body, /\bchunkNumbers\(/, 'cuts with the tested helper');
  assert.match(body, /await awaitJob\(/, 'waits for the job between chunks');
  assert.doesNotMatch(body, /await startJob\(/, 'one toast for the run, not one per chunk');
  // Fetch all and the wrong-language notice's Fetch them again (v0.62.0) both post through it. Reintroduce by posting
  // the notice's chapters in one request: the route refuses past 300, and "refetchMany posts in chunks" fails.
  for (const name of ['fetchMany', 'refetchMany']) assert.match(fn(page, name), /\bpostInChunks\(/, `${name} posts in chunks`);
  const wait = fn(page, 'awaitJob');
  assert.match(wait, /status !== 'downloading'/, 'the wait ends when the job is no longer downloading');
  assert.match(wait, /\['source-jobs'\]/, 'through the shared jobs key, so the Library ring and the band read the same answer');
});

test('the band above the chapters shows this series\' server downloads, and re-reads the list as chapters land', () => {
  // v0.49.0. The page used to refresh its chapters only when a job IT started ended, so a chapter the scheduled
  // check or someone else's Fetch landed stayed grey until a reload. Reintroduce by dropping the landedFor
  // effect from the band: "the band does not re-read the chapter list" fails. Reintroduce `pe-36` on the
  // select bar: "the bar still makes room for the pill" fails.
  const page = code(read('app/series/page.tsx'));
  const chapters = page.slice(page.indexOf('const Chapters = ('));
  assert.ok(chapters.indexOf('<SeriesServerDownloads seriesId={id} folder={series?.folder} />') >= 0
    && chapters.indexOf('<SeriesServerDownloads') < chapters.indexOf('<ChapterToolbar '), 'the band is not above the chapter list');
  assert.doesNotMatch(page, /\bpe-36\b/, 'the bar still makes room for the pill');
  const band = code(read('components/SeriesServerDownloads.tsx'));
  assert.match(band, /const landed = data \? landedFor\(data, seriesId, folder\) : null;/, 'the band does not re-read the chapter list');
  // When it re-reads is lib/serverDownloads.ts bandReload's (shouldReload, per series), tested there
  // (serverDownloads.test.ts).
  assert.match(band, /const step = bandReload\(seen\.current, seriesId, landed\);\s*seen\.current = step\.seen;\s*if \(!step\.reload\) return;/,
    'the band decides on its own when to re-read, or carries one series\' count to the next');
  // What it saw is kept per series, and that is only right if the effect runs again when the series changes: the band
  // stays mounted from series A to B, and with equal counts (usually 0) it would keep A's, so B's first landing
  // reads as a first answer and stays grey. Reintroduce by dropping `seriesId` from the deps: this fails.
  assert.match(band, /const step = bandReload\(seen\.current, seriesId, landed\);[\s\S]*?\}, \[landed, seriesId, qc\]\);/,
    'a move to another series with the same count keeps the old series\' seen');
  assert.match(band, /for \(const k of \[\['series-books', seriesId\], \['series-listing', seriesId\], \['series', seriesId\]\]\) qc\.invalidateQueries/, 'the band does not re-read the chapter list');
  assert.match(band, /const RELOAD_EVERY_MS = 4000;/, 'a sweep landing a chapter a second re-reads the page every second');
  assert.match(band, /const \{ data \} = useServerDownloads\(\);/, 'the band polls on its own');
});

test('a series with no chapters keeps its run open across Newest and Oldest', () => {
  // The `[id, asc]` reset folds every run; the default-open effect must re-apply per direction, or one tap
  // on the sort leaves a single folded run row as the whole page. Reintroduce by keying `defaultedRun` on
  // `id` alone (drop `:${asc}` and `asc` from the deps): "keyed by direction" fails.
  const page = code(read('app/series/page.tsx'));
  const start = page.indexOf('const defaultedRun = useRef');
  const effect = page.slice(start, page.indexOf('}, [', start) + 60);
  assert.match(effect, /`\$\{id\}:\$\{asc\}`/, 'keyed by direction');
  assert.match(effect, /\}, \[[^\]]*\basc\b[^\]]*\]/, 'and re-run when the direction changes');
});

test('hiding an older-chapters run drops its ghosts from the selection', () => {
  // The same rule as the ghost switch: a row nobody can see cannot stay picked, or the bar keeps counting
  // and Fetch acts on it. Reintroduce by making toggleRun only flip `expandedRuns` (no setPickedGhosts):
  // "Hide un-picks the run's numbers" fails.
  const page = code(read('app/series/page.tsx'));
  assert.match(fn(page, 'toggleRun'), /setPickedGhosts\(/, 'Hide un-picks the run\'s numbers');
  assert.match(page, /const keys = runGhosts\.map\(ghostKey\)/, 'the row keeps stable ids for duplicate-number tombstones');
  assert.match(page, /toggleRun\(r\.from, keys\)/, 'the row hands the run its stable ghost keys');
});

test('the admin footer of the sources sheet is one row, and a sheet with a footer may take 85vh', () => {
  // ⚠️ Measured at 390×667: a 172-px footer (two helper sentences, the field, the buttons) under a 75vh
  // sheet left the Translated by section -- the only place Prefer and Block live -- below the fold.
  // Reintroduce by rendering either sentence in a visible `<p>` again (not `sr-only`, not the field's
  // `title`): "the helper sentences are the field's description, not rows" fails; or by capping every
  // Sheet at `max-h-[75vh]`: "a footered sheet grows" fails.
  const sheet = code(read('components/SourcesSheet.tsx'));
  const footer = sheet.slice(sheet.indexOf('const footer = admin && ('), sheet.indexOf('return (', sheet.indexOf('const footer = admin && (')));
  assert.match(footer, /aria-describedby=\{`patience-help-/, 'the field points at its description');
  assert.doesNotMatch(footer.replace(/<p id=\{`patience-help-[^>]*sr-only[^>]*>[^<]*<\/p>/, ''), /<p\b/, 'the helper sentences are the field\'s description, not rows');
  const ui = code(read('components/ui.tsx'));
  assert.match(ui, /footer \? 'max-h-\[85vh\]' : 'max-h-\[75vh\]'/, 'a footered sheet grows');
});

test('a Modal keeps clear of the phone bottom nav', () => {
  // The nav is a root-level sibling over `main`, so it paints over the bottom 5.5 rem of a dialog capped
  // at 88vh: the add dialog's "Add to library", scrolled to its end, was under the bar at 390×740.
  // Reintroduce by dropping the `pb-[calc(5.5rem+…)]` from the backdrop or restoring a plain
  // `max-h-[88vh]` on the panel: the matching assertion fails.
  const modal = code(read('components/ConfirmDialog.tsx'));
  assert.match(modal, /pb-\[calc\(5\.5rem\+env\(safe-area-inset-bottom\)\)\] backdrop-blur-xs lg:pb-4/, 'the backdrop leaves the bar\'s band free below lg');
  assert.match(modal, /max-h-\[calc\(100dvh-7\.5rem-env\(safe-area-inset-bottom\)\)\] w-full lg:max-h-\[88vh\]/, 'the panel is capped under that band, 88vh from lg up');
});

test('a row caption carries its text as a title, and the desktop grid shows the short date', () => {
  // A 287-px grid cell leaves the caption ≈71 px beside "3d ago" and a group name is ≈90: the hover reads
  // what the ellipsis hid, and "3d" gives the caption the word back. Reintroduce by dropping `title=` from
  // RowCaption's <p>: "the caption has a title" fails; or by rendering one span with relativeTime in both
  // forms: "the grid gets the short form" fails.
  // v0.49.0: the short form is lib/format.ts relativeTimeShort (format.test.ts holds its words). Cutting
  // " ago" off the sentence matched nothing once every other language spoke through Intl, and the grid said
  // "vor 3 Tagen". Reintroduce that cut: "the grid cuts the sentence" fails.
  const page = code(read('app/series/page.tsx'));
  const cap = page.slice(page.indexOf('function RowCaption('), page.indexOf('function RowDate('));
  assert.match(cap, /<p className=\{`mt-0\.5 truncate[^>]*title=\{title\}/, 'the caption has a title');
  const date = page.slice(page.indexOf('function RowDate('), page.indexOf('function ChapterRow('));
  assert.doesNotMatch(date, /replace\(\/ ago/, 'the grid cuts the sentence');
  assert.match(date, /className="hidden lg:inline">\{relativeTimeShort\(iso\)\}/, 'the grid gets the short form');
  assert.match(date, /className="lg:hidden">\{relativeTime\(iso\)\}/, 'the phone keeps the long one');
});

test("a tombstone's words are read whole at every width: a tag of their own that wraps (v0.55.7)", () => {
  // In the three-column grid at 1280 a row with a full date leaves the caption 51-68 px, and the tombstone chip sat in
  // the one line that truncates as a whole: "File no longer on disk" read "File no lo…", "Deleted from the server"
  // "Deleted from th…", and in German not even at 390. Now the words are a tag of their own that takes the line's
  // width and wraps inside it: the sentence below lg, the short words in the grid, the sentence for a screen reader
  // and on hover. Reintroduce the chip as it was (`me-1 rounded-full`, one line): "the tombstone's words are cut"
  // fails; show the sentence in the grid too: "the grid shows the sentence" fails.
  const page = code(read('app/series/page.tsx'));
  const cap = page.slice(page.indexOf('function RowCaption('), page.indexOf('function RowDate('));
  const at = cap.indexOf('<span data-tombstone');
  assert.ok(at > 0, "the tombstone's words are not a tag of their own");
  const tag = cap.slice(at, cap.indexOf('{short &&', at));
  const cls = /className="([^"]*)"/.exec(tag)![1].split(/\s+/);
  for (const c of ['max-w-full', 'break-words']) assert.ok(cls.includes(c), `the tombstone's words are cut (no ${c})`);
  assert.ok(!cls.some((c) => /^(truncate|whitespace-nowrap|shrink-0)$/.test(c)), "the tombstone's words are cut (held to one line)");
  // A box that may take two lines is a squared tag, as the chapter sheet's are; a capsule bent round two lines is not.
  assert.ok(!cls.includes('rounded-full'), 'a tag that wraps is a capsule');
  assert.match(tag, /<span aria-hidden="true" className="lg:hidden">\{pruned\.full\}<\/span>/, 'the list below lg does not show the sentence');
  assert.match(tag, /<span aria-hidden="true" className="hidden lg:inline">\{pruned\.short\}<\/span>/, 'the grid shows the sentence');
  assert.match(tag, /<span className="sr-only">\{pruned\.full\}<\/span>/, 'a screen reader does not hear the sentence');
  assert.match(cap, /const title = \[\.\.\.\(pruned \? \[pruned\.full\] : \[\]\)/, 'the hover title does not say the sentence');
  // In a row that wraps, with the hover title, and the group's caption after it still ending in an ellipsis.
  const row = cap.slice(cap.lastIndexOf('<div', at), at);
  assert.match(row, /className=\{`mt-0\.5 flex flex-wrap [^`]*`\} title=\{title\}/, "the tombstone's words are cut (not in a row that wraps)");
  assert.match(cap, /<span className="min-w-12 flex-1 basis-0 truncate">\{caption\}<\/span>/, "the group's caption beside a tombstone no longer ends in an ellipsis");
});

// ---- #69: read marks on the grey rows (chapters the server does not hold) -------------------------------

test('a grey row the reader marked reads as read, stays grey, and carries Mark read / Mark unread', () => {
  // The read treatment is the chapter row's (filled grey dot, dimmed title) plus a ✓ in the empty thumb;
  // the dashed box and the dimming stay, because the server still does not have it. Reintroduce by
  // dropping the ✓ or the filled dot: "a read ghost shows the tick" / "and the filled dot" fails; by
  // rendering the ⋯ in select mode: "the menu hides in select mode" fails.
  const page = code(read('app/series/page.tsx'));
  const row = page.slice(page.indexOf('function GhostRow('), page.indexOf('interface StartedJob'));
  assert.ok(row.length > 100, 'GhostRow is where the scan expects it');
  assert.match(row, /const read = ghost\.read === true/, 'the row reads the listing\'s flag');
  assert.match(row, /\{read && !selectable && \([\s\S]{0,200}<IcCheck\b/, 'a read ghost shows the tick');
  assert.match(row, /read \? 'bg-ink-600' : 'border border-ink-600'/, 'and the filled dot');
  assert.match(row, /read \? 'text-fog-500' : 'text-fog-300'/, 'and the dimmed title');
  assert.match(row, /border border-dashed border-ink-600/, 'the thumb stays dashed: still not on the server');
  // #240 put an admin's Hide on the same menu: it is drawn for either action, and still never in select mode.
  assert.match(row, /const hasMenu = !!onMark \|\| !!onHide/, 'the menu is drawn for either of its actions');
  assert.match(row, /\{hasMenu && !selectable && \(/, 'the menu hides in select mode');
  assert.match(row, /onMark\(!read\)/, 'the mark toggles');
  assert.match(page, /onMark=\{\(completed\) => markGhost\(r\.ghost, completed\)\}/, 'the page hands every grey row the action and its stable identity');
});

test('select mode marks the grey rows too, through their own route in chunks of its cap', () => {
  // ⚠️ Select mode is how a reader who reads elsewhere ticks a stretch of chapters the server never fetched.
  // Reintroduce by marking `pickedBookList` alone in bulkMark: "the picked grey rows are marked" fails; by
  // enabling the two chips on `pickedBookList.length` again: "enabled with only grey rows picked" fails.
  const page = code(read('app/series/page.tsx'));
  const bulk = fn(page, 'bulkMark');
  assert.match(bulk, /const tombstones = pickedGhostList\.flatMap\(\(g\) => g\.bookId \? allBooks\.filter\(\(b\) => b\.id === g\.bookId\) : \[\]\)/,
    'deleted ghosts resolve to their own book rows, including duplicates on one number');
  assert.match(bulk, /await setRead\(\[\.\.\.pickedBookList, \.\.\.tombstones\], completed\)/,
    'picked chapters and deliberate tombstones keep book progress');
  assert.match(bulk, /const listed = pickedGhostList\.filter\(\(g\) => !g\.bookId\);\s*const ok = listed\.length \? await markGhosts\(listed\.map\(\(g\) => g\.number\), completed\) : true/,
    'source-only grey rows use the by-number route');
  assert.match(page, /disabled=\{acting \|\| !pickedCount\} onClick=\{\(\) => bulkMark\(true\)\}/, 'Mark read is enabled with only grey rows picked');
  assert.match(page, /disabled=\{acting \|\| !pickedCount\} onClick=\{\(\) => bulkMark\(false\)\}/, 'Mark unread is enabled with only grey rows picked');
  const marks = fn(page, 'markGhosts');
  assert.match(marks, /chunkNumbers\(numbers, MARK_CHUNK\)/, 'cut at the route\'s cap');
  assert.match(marks, /\/listing-progress`/, 'the by-number route, not the book progress endpoint');
  assert.match(marks, /method: completed \? 'POST' : 'DELETE'/);
  // The cap is the route's: a chunk one number larger is a 400 for the whole chunk.
  const lib = readFileSync(join(ROOT, '../bff/src/lib/listingProgress.ts'), 'utf8');
  const cap = Number(/export const LISTING_MARK_MAX = (\d+);/.exec(lib)?.[1]);
  const rows = read('lib/chapterRows.ts');
  assert.equal(Number(/export const MARK_CHUNK = (\d+);/.exec(rows)?.[1]), cap, 'MARK_CHUNK is the server\'s LISTING_MARK_MAX');
});

test('Mark all read never touches the grey rows', () => {
  // ⚠️ One tap must not tick 800 listed chapters: a contiguous run of ticks is what the trackers are told.
  // Reintroduce by adding the ghosts to markAllRead's `todo`: the body names them and this fails.
  const page = code(read('app/series/page.tsx'));
  const all = fn(page, 'markAllRead');
  assert.match(all, /books\?\.content/, 'it reads the chapters on the server');
  assert.doesNotMatch(all, /ghost|Ghost|listing/, 'and nothing about the grey rows');
});

test('the series page only starts a slow archive; watching it is the band\'s', () => {
  // #117, the critic's ruling: one live status surface, the band above the chapter list. The Actions column
  // and the older-chapters row offer "Archive slowly" while there is something to archive and no archive on
  // it; a run the archive is fetching offers Show and nothing else. Reintroduce by offering Fetch all on the
  // archive's run (drop `!archiving &&`): "the archive's run offers Fetch all" fails.
  const page = code(read('app/series/page.tsx'));
  assert.match(page, /const mayArchive = canDownload\(user\) && !!listing && !listing\.archive\s*&& ghosts\.some\(\(g\) => \(g\.why === 'floor' \|\| g\.why === 'missing'\) && !haveNumbers\.has\(g\.number\)\);/,
    'Archive slowly is offered on a series already being archived, or with nothing to archive');
  assert.match(page, /\{!archiving && canDownload\(user\) && numbers\.length > 0 && \(/, "the archive's run offers Fetch all");
  assert.match(page, /\{!archiving && mayArchive && numbers\.length > 0 && \(/, "the archive's own run offers to start it again");
  assert.match(page, /const runGhosts = filteredGhosts\.filter\(\(g\) => g\.why === r\.why &&/, 'a run hands Hide the other kind\'s ghosts');
  assert.match(page, /const numbers = runGhosts\.map\(\(g\) => g\.number\)/, 'a run still hands Fetch all its chapter numbers');
  // The supply line's "not here yet" is what the sweep would take: the archive's numbers are not. Since v0.50.0 the
  // rule is lib/chapterRows.ts countsAsBehind, which chapterRows.test.ts holds to it for every kind of ghost.
  assert.match(page, /notHere: ghosts\.filter\(\(g\) => countsAsBehind\(g\) && !haveNumbers\.has\(g\.number\)\)\.length,/,
    "the supply line counts the archive's chapters as behind");
  const band = code(read('components/SeriesServerDownloads.tsx'));
  assert.match(band, /\{archive && <ArchiveBand item=\{archive\} view=\{data\?\.archive\} \/>\}/, 'the band has no archive line');
  assert.match(band, /const tileLine = !!tile && !\(tile\.archive && archive\);/, "the archive's chapter in flight is a second line beside its own");
  assert.match(band, /\{tile && tileLine && \(/, "the archive's chapter in flight is a second line beside its own");
});

test('a failed download on a series being archived keeps its way into Library -> Downloads', () => {
  // The failed row's "See all" showed only with no tile at all; an archive row's tile hides its own line, so a failed
  // Fetch on a series being archived had no link. And `??` kept the archive tile's empty folder, losing the failed
  // job's. Reintroduce `{!tile && <Link`: the first assertion fails; `??`: the second.
  const band = code(read('components/SeriesServerDownloads.tsx'));
  const failed = band.slice(band.indexOf('data-band-state="failed"'));
  assert.match(failed, /\{!tileLine && <Link href=\{href\}/, 'the failed row has no See all beside an archive row');
  assert.match(band, /const href = downloadsHref\(tile\?\.folder \|\| failed\?\.job\.folder \|\| folder\);/, 'an empty folder wins over the failed download\'s');
});

test('the header counts chapters or volumes in the reader\'s words, one key to a count', () => {
  // `{series.booksCount} {mostlyVolumes ? 'volumes' : 'chapters'}` was English in every language, and "1 chapters"
  // (the e2e walk, Walk Gap's member band). Reintroduce it: the page assertion names it.
  assert.equal(bookCountText(1), '1 chapter');
  assert.equal(bookCountText(12), '12 chapters');
  assert.equal(bookCountText(0), '0 chapters');
  assert.equal(bookCountText(1, true), '1 volume');
  assert.equal(bookCountText(7, true), '7 volumes');
  const page = code(read('app/series/page.tsx'));
  assert.match(page, /const headerCount = onDevice \? books\?\.content\.length : series\?\.booksCount;/, 'the device filter must count only saved chapters');
  assert.match(page, /headerCount !== undefined \? <>\{bookCountText\(headerCount, mostlyVolumes\)\}<\/> : null,/, 'the header count is bare English again');
  assert.doesNotMatch(page, /mostlyVolumes \? 'volumes' : 'chapters'/, 'the header count is bare English again');
});

test('an unrated series says "Rate this" in the reader\'s words, and a rated one how to take it back', () => {
  // It was a bare string literal beside the stars, English in every language (the v0.49.1 translation review, pt-BR).
  // Since v0.60.0 it is the ratings panel's caption (components/RatingsPanel.tsx), and a rated series says instead that
  // tapping its star again clears it. Reintroduce the literal: "Rate this is bare English again".
  const panel = code(read('components/RatingsPanel.tsx'));
  assert.match(panel, /const caption = value \? tr\('Tap again to clear'\) : tr\('Rate this'\);/, 'Rate this is bare English again');
  assert.doesNotMatch(panel, /: 'Rate this'/, 'Rate this is bare English again');
  // Said once: the page does not say it again beside the panel.
  assert.doesNotMatch(code(read('app/series/page.tsx')), /Rate this/, 'the page says Rate this again, beside the panel');
});

test('the chapter select bar says it removes chapters, and where the series\' own Remove is (v0.52.0)', () => {
  // p3t3t3 (discussion #72): the bar's greyed "Delete from server" was read as the way to remove the SERIES. The bar
  // is up from the moment Select is, its Remove counts what it acts on, and with nothing ticked it says how to use it
  // and offers the series' own Remove. Reintroduce by showing the bar only once something is ticked
  // (`selecting && pickedCount > 0`): "the bar is not up from Select" fails; by dropping the hint line: "nothing
  // says how to remove chapters, or where the series' Remove is" fails.
  const page = code(read('app/series/page.tsx'));
  assert.match(page, /const Toolbar = selecting && \(/, 'the bar is not up from Select');
  assert.match(page, /deletable\.length === 1 \? tr\('Remove 1 chapter'\) : deletable\.length \? tr\('Remove \{n\} chapters', \{ n: deletable\.length \}\) : tr\('Remove chapters'\)/,
    'the Remove does not say how many chapters it removes');
  const hint = page.slice(page.indexOf('data-remove-hint'));
  assert.match(page, /\{isAdmin && !deletable\.length && \(\s*<p [^>]*data-remove-hint>/, 'nothing says how to remove chapters, or where the series\' Remove is');
  assert.match(hint, /tr\('Tick chapters to remove them'\)/);
  assert.match(hint, /onClick=\{\(\) => \{ leaveSelect\(\); setDeleting\(true\); \}\}[^>]*>\s*\{tr\('Remove the whole series'\)\}/, 'the link is not the series\' Remove');
  // The hint makes the bar a line taller (two in German, over four rows of chips at 390 px), so the room under the
  // last rows is the bar's measured height, not a fixed pb-40. Reintroduce by putting the fixed padding back on the
  // page and dropping the room: "the room under the rows does not follow the bar's height" fails.
  assert.match(page, /\{Toolbar && <SelectBarRoom \/>\}\s*<\/div>\s*\);\s*\}/, 'the room under the rows does not follow the bar\'s height');
  assert.match(page, /function SelectBarRoom\(\) \{\s*const \{ toolbarHeight \} = useLayers\(\);[\s\S]*?height: `calc\(\$\{toolbarHeight\}px \+ env\(safe-area-inset-bottom\) \+ 1rem\)`/,
    'the room is not the measured bar');
});

test('Mark caught up floors the series where Auto-update is, and its Undo puts the old floor back (v0.52.0)', () => {
  // Discussion #72. Reintroduce by undoing with `null` instead of the answer's `previous`: "Undo does not put back
  // the floor the answer reported" fails, and a series added as Latest 25 loses its floor to an Undo. Edit details
  // is components/SeriesEditor.tsx since v0.53.0 (its New chapters tab).
  const page = code(read('components/SeriesEditor.tsx'));
  assert.match(page, /onClick=\{\(\) => void floorTo\('caught_up'\)\}/, 'the confirmation does not mark it caught up');
  assert.match(page, /json: \{ chapterFloor \}/, 'the floor is not what is sent');
  assert.match(page, /onClick=\{\(\) => void floorTo\(caught\.previous\)\}/, 'Undo does not put back the floor the answer reported');
  // Asked first, in place, saying what it does.
  assert.match(page, /caught === 'asking' && \(/);
  assert.match(page, /tr\('Chapters already out are not fetched; only new ones are, from the next check\./);
});

test('an admin copies a chapter\'s file path and the series\' folder with one tap (#136)', () => {
  // Reintroduce by dropping the menu entry: "a chapter's menu cannot copy its file path" fails. The folder and the
  // copy itself are Edit details' (components/SeriesEditor.tsx, its Files tab, since v0.53.0), which the page imports.
  const page = code(read('app/series/page.tsx'));
  const editor = code(read('components/SeriesEditor.tsx'));
  assert.match(page, /\.\.\.\(onCopyPath \? \[\{ label: tr\('Copy file path'\), divider: !onEdit, onSelect: onCopyPath \}\] : \[\]\)/, 'a chapter\'s menu cannot copy its file path');
  assert.match(page, /onCopyPath=\{isAdmin && b\.path \? \(\) => void copyPath\(b\.path!, toast\) : undefined\}/, 'the copy is offered to someone other than an admin');
  assert.match(page, /import \{[^}]*\bcopyPath\b[^}]*\} from '@\/components\/SeriesEditor'/, 'the page copies with a copy of its own');
  assert.match(editor, /\{series\.paths\.map\(\(path\) => \(/, 'Edit details does not show the folder');
  assert.match(editor, /onClick=\{\(\) => void copyPath\(path, toast\)\}/, 'the folder is not copied with one tap');
  assert.match(editor, /toast\(tr\('Copied: \{path\}', \{ path: shown \}\), 'success'\)/, 'a copy is not said');
});

test('the favourite button and the save notices are in the reader\'s words (v0.52.0)', () => {
  // The toast key "Saved" read as a past action in ja and ar, where the button needs a state. Since v0.60.0 it is a key
  // (components/SeriesKeys.tsx FavouriteKey) and a toggle: its word stays "Favourite", and `aria-pressed` with the filled
  // heart says whether it is on -- a state said twice ("In favourites", pressed) reads as two. Reintroduce
  // `label={fav ? 'Saved' : 'Favorite'}`: the key is English in every language, and this fails.
  const page = code(read('app/series/page.tsx'));
  const keys = code(read('components/SeriesKeys.tsx'));
  assert.match(keys, /<SeriesKey icon=\{heart\} label=\{tr\('Favourite'\)\}[^>]*attrs=\{\{ 'aria-pressed': on,/, 'the favourite key is not translated, or not a toggle');
  assert.match(page, /<FavouriteKey on=\{fav\} pops=\{favPops\} onToggle=\{toggleFav\} \/>/, 'the page has no favourite key');
  assert.match(page, /tr\('Saved\. \{n\} readers had finished this chapter\.', \{ n: r\.affectedUsers \}\)/, 'the chapter save notice is not a counted pair');
  assert.doesNotMatch(page, /reader\(s\)/, 'a "(s)" plural is back');
  // Edit details' check key was the last bare English on the page (v0.52.0); it is components/SeriesEditor.tsx's
  // since v0.53.0. Reintroduce `'Check for new chapters now'` without tr(): "the check key is English in every
  // language" fails.
  assert.match(code(read('components/SeriesEditor.tsx')), /\{checking \? tr\('Checking…'\) : tr\('Check for new chapters now'\)\}/, 'the check key is English in every language');
  assert.match(code(read('lib/deleteFiles.ts')), /res\.files === 1 \? tr\('Deleted 1 file, \{size\}', \{ size \}\) : tr\('Deleted \{n\} files, \{size\}', \{ n: res\.files, size \}\)/,
    'Delete files says "file(s)" again');
  // A delete that left files it could not look at says so (lib/deleteFiles.ts). Reintroduce the plain success toast in
  // app/admin/page.tsx: "Delete files does not say what it left" fails, and the admin reads a clean delete. Since
  // v0.95.0 (#328) an answer with nothing deleted and nothing marked, only files it could not prove gone, is said by
  // the question that follows instead (deleteFiles.test.ts holds that guard).
  assert.match(code(read('app/admin/page.tsx')),
    /const notice = deleteFilesNotice\(res\);\s*if \(res\.files \|\| res\.gone \|\| res\.unchecked \|\| !res\.unproven\) toast\(notice\.message, notice\.type\)/,
    'Delete files does not say what it left');
});

test('a work in two languages switches edition under the title, on the phone and over the banner (v0.52.0)', () => {
  // #72. Reintroduce by dropping the desktop chips' `pointer-events-auto`: they sit in the title block over the
  // banner, which takes no taps, and nothing happens when one is pressed.
  const page = code(read('app/series/page.tsx'));
  assert.match(page, /<div role="group" aria-label=\{tr\('Editions'\)\}/, 'the editions are not one labelled group');
  assert.match(page, /\{editions && <EditionChips editions=\{editions\} onAdd=\{addLanguage\} className="pointer-events-auto mt-3" \/>\}/, 'the chips over the banner take no taps');
  assert.match(page, /\{editions && <EditionChips editions=\{editions\} onAdd=\{addLanguage\} className="mt-3 lg:hidden" \/>\}/, 'the phone has no switcher');
  assert.match(page, /seed=\{\{ kind: 'edition', of: id, title, \.\.\.addingLang \}\}/, '"+ Language" does not open the add dialog for this series');
});

test('a file holding a range of chapters holds every number in it on the series page (v0.55.2, #150)', () => {
  // `Batman 01-07`: its 2 to 7 are not grey rows, not "not here", not hollow chips, and "Mark previous as read" from
  // chapter 5 does not mark a `03-07` file read. Reintroduce `new Set(allBooks.map((b) => b.number))` for
  // haveNumbers: the first assertion fails; `x.number < b.number` for Mark previous: the last one does.
  const page = code(read('app/series/page.tsx'));
  assert.match(page, /const haveNumbers = useMemo\(\(\) => heldBy\(allBooks\), \[allBooks\]\);/, 'the page\'s held numbers ignore range files');
  assert.match(page, /const liveNumbers = useMemo\(\(\) => heldBy\(allBooks\.filter\(\(b\) => !b\.pruned\)\), \[allBooks\]\);/,
    'the sheet\'s solid chips ignore range files');
  assert.match(page, /\.filter\(\(x\) => lastOf\(x\) < b\.number && !x\.readProgress\?\.completed\)/,
    'Mark previous as read marks a range file that runs past this chapter');
});

test('an admin fetches one chapter again, or deletes it from the server, from its ⋯ (v0.62.0)', () => {
  // The report: "It would be nice if I could delete individual files rather than the whole manga." Both were in the
  // select bar only. Reintroduce by dropping either entry: its line here fails.
  const page = code(read('app/series/page.tsx'));
  assert.match(page, /\.\.\.\(onRefetch \? \[\{ label: tr\('Fetch again'\), divider: true, onSelect: onRefetch \}\] : \[\]\)/, 'no Fetch again in the menu');
  assert.match(page, /\.\.\.\(onDelete \? \[\{ label: tr\('Delete from server'\), divider: !onRefetch, danger: true, onSelect: onDelete \}\] : \[\]\)/, 'no Delete from server in the menu');
  // An admin's, on a file Uchiyomi downloaded -- the routes refuse anything else -- and Delete not on a file already
  // deleted. Reintroduce by dropping `b.owned`: a chapter in a library the admin built offers both, and both fail.
  assert.match(page, /onRefetch=\{isAdmin && b\.owned \? \(\) => setConfirming\(\{ what: 'refetch', books: \[b\] \}\) : undefined\}/);
  assert.match(page, /onDelete=\{isAdmin && b\.owned && !b\.pruned \? \(\) => setConfirming\(\{ what: 'delete', books: \[b\] \}\) : undefined\}/);
  // Each asks first, in the select bar's own dialog, which acts on what it was opened with. Reintroduce by confirming
  // with the selection (`deletable`): the row's Delete deletes nothing, or what is ticked.
  assert.match(page, /onConfirm=\{\(\) => deleteBooks\(confirming\.books\)\}/);
  assert.match(page, /onConfirm=\{\(\) => refetchBooks\(confirming\.books\)\}/);
});

// ---- #240, rebuilt to hide only: Hide chapter N, and Show hidden chapters ----------------------------------------

test('Hide chapter N: an admin\'s, on both kinds of row and in the select bar, never a range, never a delete', () => {
  // #240's labels sat beside "Remove from library" (the whole series, hidden) and the select bar's "Remove 3 chapters"
  // (Delete from server): two near-identical destructive actions. Hide says what it does, in the plain key, and asks
  // first in a dialog that is not red. Reintroduce by drawing it with `btn-key-danger`: "the select bar's Hide is not
  // the red key" fails; by offering it on a range file: "never on a file holding a range" fails.
  const page = code(read('app/series/page.tsx'));
  const row = page.slice(page.indexOf('function ChapterRow('), page.indexOf('function SelectBubble('));
  assert.match(row, /\.\.\.\(onHide \? \[\{ label: tr\('Hide chapter \{n\}', \{ n: book\.number \}\)/, 'a chapter row offers Hide chapter N');
  assert.match(row, /hook: 'hide-chapter', onSelect: onHide/, 'the walks find it by what it does, in any language');
  const ghost = page.slice(page.indexOf('function GhostRow('), page.indexOf('interface StartedJob'));
  assert.match(ghost, /\.\.\.\(onHide \? \[\{ label: tr\('Hide chapter \{n\}', \{ n: ghost\.number \}\)/, 'a grey row offers Hide chapter N');
  assert.match(ghost, /hook: 'hide-chapter', onSelect: onHide/);
  assert.match(page, /onHide=\{isAdmin && b\.numberEnd == null \? \(\) => setHiding\(\[b\.number\]\) : undefined\}/, 'never on a file holding a range');
  assert.match(page, /onHide=\{isAdmin && r\.ghost\.numberEnd == null \? \(\) => setHiding\(\[r\.ghost\.number\]\) : undefined\}/, 'an admin\'s alone');
  const bar = page.slice(page.indexOf('data-hide-chapters') - 200, page.indexOf('data-hide-chapters') + 300);
  assert.ok(bar.includes('isAdmin &&'), 'the select bar\'s Hide is an admin\'s');
  assert.doesNotMatch(bar, /btn-key-danger/, "the select bar's Hide is not the red key");
  assert.match(bar, /tr\('Hide 1 chapter'\)/, 'the bar counts what it hides');
  // The confirmation: asked first, and not the red button.
  const dialog = page.slice(page.indexOf('{hiding && ('), page.indexOf('{showHidden &&'));
  assert.ok(dialog.length > 100, 'the hide asks first');
  assert.doesNotMatch(dialog, /\bdanger\b/, 'the hide is drawn as a delete');
  assert.match(dialog, /Nothing is deleted/, 'the confirmation says nothing is deleted');
  // Nothing in it reads like Remove: #240's "Remove from library" and "Remove from series" were the collision.
  for (const part of [row.slice(row.indexOf('onHide ?')), ghost.slice(ghost.indexOf('onHide ?')), bar, dialog]) {
    assert.doesNotMatch(part.slice(0, 400), /tr\('Remove/, 'a Hide label says Remove');
  }
  // In chunks of the route's 500, and every surface refreshed after.
  const hide = page.slice(page.indexOf('const hideChapters = async'), page.indexOf('const deleteBooks = async'));
  assert.match(hide, /i \+= 500/, 'the hide is sent in chunks of the route\'s cap');
  assert.match(hide, /\/chapters\/hide`/);
  assert.match(hide, /invalidateChapters\(\)/, 'the chapters, grey rows and More\'s count are refreshed');
});

test('Show hidden chapters: from More, the hidden numbers with Restore, through the shared dialog', () => {
  const page = code(read('app/series/page.tsx'));
  assert.match(page, /case 'hidden': setShowHidden\(true\); break;/, 'More opens the list');
  assert.match(page, /hiddenChapters: series\?\.hiddenChapters \?\? 0/, "More is told the series' count");
  const dlg = code(read('components/HiddenChapters.tsx'));
  // The shared Modal: aria-modal on the notices' dialog layer (useLayer('dialog')), Escape, focus back, and a panel
  // the smooth scroller leaves alone (data-lenis-prevent). Reintroduce a hand-rolled overlay: this fails.
  assert.match(dlg, /<Modal title=\{tr\('Hidden chapters'\)\}/, 'the list is a hand-rolled overlay');
  assert.match(dlg, /const path = `\/api\/admin\/series\/\$\{encodeURIComponent\(seriesId\)\}\/chapters`/);
  assert.match(dlg, /`\$\{path\}\/hidden`/, 'the list is asked of the hidden route');
  assert.match(dlg, /`\$\{path\}\/unhide`/, 'Restore goes through the unhide route');
  assert.match(dlg, /restore\(\{ numbers: \[h\.number\] \}\)/, 'Restore on each');
  assert.match(dlg, /restore\(\{ all: true \}\)/, 'Restore all');
  assert.match(dlg, /className="btn-key"/, 'the actions are squared keys');
  // By the count: an array dependency made fresh each render re-ran the effect for ever (React #185).
  assert.match(dlg, /\[list\.isSuccess, count, onClose\]/, 'the self-close effect depends on the array');
});

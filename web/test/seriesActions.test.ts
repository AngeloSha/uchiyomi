// The series page's four keys and its More (v0.60.0): lib/seriesActions.ts decides who sees what, per role, and
// components/SeriesKeys.tsx draws it -- a menu from lg up, a sheet below.
//
// Under the cover there were eight to twelve stacked buttons, and on a 768-px-tall screen an admin's last ones ran past
// the bottom of the sticky column. Each item keeps the rule it had as a button; those rules are run here per role, the
// sheet is rendered statically (as actionList.test.ts renders its rows), and the page's wiring is read from source.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'fs';
import { join } from 'path';
import * as React from 'react';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { notesLabel, offlineKeyShown, seriesActionGroups, type SeriesActionsInput } from '../lib/seriesActions';
import { SeriesMoreSheet, moreMenuItems } from '../components/SeriesKeys';
import { setActiveLocale } from '../lib/format';
import { setActiveDict } from '../lib/i18n';

// Under tsx the components compile to the classic `React.createElement`, which they look up as a global.
(globalThis as { React?: unknown }).React = React;
setActiveLocale('en');
setActiveDict({});

const ROOT = join(__dirname, '..');
const read = (p: string) => readFileSync(join(ROOT, p), 'utf8');
const code = (src: string): string => src.replace(/\{\/\*[\s\S]*?\*\/\}/g, '').replace(/\/\*[\s\S]*?\*\//g, '')
  .split('\n').filter((l) => !l.trim().startsWith('//')).join('\n');

const MEMBER: SeriesActionsInput = { isAdmin: false, mayDownload: false, booksCount: 40, mayArchive: false, autoHero: false, hasFolder: false };
const DOWNLOADER: SeriesActionsInput = { ...MEMBER, mayDownload: true, mayArchive: true };
const ADMIN: SeriesActionsInput = { isAdmin: true, mayDownload: true, booksCount: 40, mayArchive: true, autoHero: true, hasFolder: true };
/** The groups as `group: item item …`, the shape a person sees. */
const shape = (x: SeriesActionsInput) => seriesActionGroups(x).map((g) => `${g.id}: ${g.items.map((i) => i.id).join(' ')}`);

test('a member: their reading, and the link -- nothing that fetches or changes the series', () => {
  // Reintroduce Find missing chapters for everyone (drop `x.mayDownload &&`): "a member is offered" fails.
  assert.deepEqual(shape(MEMBER), ['reading: notes markAllRead markAllUnread', 'share: copyLink openTab'], 'a member is offered more than their own');
  const headings = seriesActionGroups(MEMBER).map((g) => g.heading);
  assert.deepEqual(headings, ['Reading', 'Share']);
});

test('#519: Translate next unread chapters only where the server translates and the series has chapters', () => {
  // Reintroduce by dropping `x.mayTranslate &&`: every member on every server is offered a translation that cannot run.
  assert.deepEqual(shape(MEMBER)[0], 'reading: notes markAllRead markAllUnread');
  assert.deepEqual(shape({ ...MEMBER, mayTranslate: true })[0], 'reading: notes markAllRead markAllUnread translateAhead');
  assert.deepEqual(shape({ ...MEMBER, mayTranslate: true, booksCount: 0 })[0], 'reading: notes');
  const item = seriesActionGroups({ ...MEMBER, mayTranslate: true, offline: true })[0].items.find((i) => i.id === 'translateAhead');
  assert.deepEqual([item?.hook, item?.disabled], ['translate-ahead', true], 'greyed offline, found by its hook');
});

test('one who may download: Find missing chapters from three chapters, and the slow archive while there is something to archive', () => {
  assert.deepEqual(shape(DOWNLOADER), ['reading: notes markAllRead markAllUnread', 'chapters: findMissing archive', 'share: copyLink openTab']);
  // The route refuses Find missing below three chapters, so it is not offered there.
  assert.deepEqual(shape({ ...DOWNLOADER, booksCount: 2 }).find((g) => g.startsWith('chapters')), 'chapters: archive');
  // No archive to start (the page's mayArchive): no Archive slowly.
  assert.deepEqual(shape({ ...DOWNLOADER, mayArchive: false }).find((g) => g.startsWith('chapters')), 'chapters: findMissing');
  // A "Nothing yet" series: nothing to mark.
  assert.deepEqual(shape({ ...DOWNLOADER, booksCount: 0 })[0], 'reading: notes');
});

test('an admin: Check for new chapters, and the admin group with Remove from library last, in red', () => {
  assert.deepEqual(shape(ADMIN), [
    'reading: notes markAllRead markAllUnread',
    'chapters: findMissing archive checkNew',
    'share: copyLink openTab',
    'admin: edit cover move newBanner rename remove',
  ]);
  const admin = seriesActionGroups(ADMIN).find((g) => g.id === 'admin')!;
  assert.equal(admin.heading, 'Admin');
  assert.deepEqual(admin.items.map((i) => [i.label, !!i.danger]), [
    ['Edit details', false], ['Change cover', false], ['Move library', false], ['New banner', false], ['Rename folder', false], ['Remove from library', true],
  ]);
  // New banner only while the hero is the automatic one; Rename folder only with a folder (sent to admins only).
  assert.deepEqual(shape({ ...ADMIN, autoHero: false, hasFolder: false }).at(-1), 'admin: edit cover move remove');
  // Never an admin's for anyone else, whatever else is true.
  for (const x of [{ ...ADMIN, isAdmin: false }, { ...DOWNLOADER, autoHero: true, hasFolder: true }]) {
    const ids = seriesActionGroups(x).flatMap((g) => g.items.map((i) => i.id));
    for (const own of ['checkNew', 'edit', 'cover', 'move', 'newBanner', 'rename', 'remove'] as const) assert.ok(!ids.includes(own), `${own} is offered to a non-admin`);
  }
});

test('the items a browser walk finds by their hook, whatever the language', () => {
  const all = seriesActionGroups(ADMIN).flatMap((g) => g.items);
  const hook = (id: string) => all.find((i) => i.id === id)?.hook;
  assert.equal(hook('archive'), 'archive-slowly');
  assert.equal(hook('newBanner'), 'new-banner');
  assert.equal(hook('edit'), 'edit-details');
  assert.equal(hook('cover'), 'change-cover');
  assert.equal(hook('move'), 'move-library');
  assert.equal(hook('remove'), 'remove-series');
});

test('offline the items that need the server are greyed, not hidden; a running job greys its own', () => {
  const off = seriesActionGroups({ ...ADMIN, offline: true }).flatMap((g) => g.items);
  assert.deepEqual(off.filter((i) => !i.disabled).map((i) => i.id), ['notes', 'copyLink', 'openTab']);
  const busy = seriesActionGroups({ ...ADMIN, busy: { checkNew: true, archive: true } }).flatMap((g) => g.items);
  assert.deepEqual(busy.filter((i) => i.disabled).map((i) => i.id), ['archive', 'checkNew']);
});

test('the notes door: saved pages, else notes, else "Add a note" -- and neutral until the counts are asked for', () => {
  // The counts cost two requests and are asked for only when More opens (the page's `askedNotes`).
  assert.equal(notesLabel(null), 'Notes and saved pages');
  assert.equal(notesLabel({ moments: 1, notes: 4 }), '1 saved page');
  assert.equal(notesLabel({ moments: 3, notes: 0 }), '3 saved pages');
  assert.equal(notesLabel({ moments: 0, notes: 1 }), '1 note');
  assert.equal(notesLabel({ moments: 0, notes: 5 }), '5 notes');
  assert.equal(notesLabel({ moments: 0, notes: 0 }), 'Add a note');
  assert.equal(seriesActionGroups({ ...MEMBER, notes: { moments: 2, notes: 0 } })[0].items[0].label, '2 saved pages');
});

test('the Offline key: never in Uchiyomi Desktop, never on a series with nothing to save', () => {
  // Reintroduce the key on desktop (drop `!x.desktop`): the chapters are files on that computer already, and a copy
  // in the window's storage stores every one twice -- "the desktop app shows Offline" fails.
  assert.equal(offlineKeyShown({ nothingYet: false, desktop: false }), true);
  assert.equal(offlineKeyShown({ nothingYet: false, desktop: true }), false, 'the desktop app shows Offline');
  assert.equal(offlineKeyShown({ nothingYet: true, desktop: false }), false, 'a series with nothing to save shows Offline');
});

test('More as a menu: each group named above its first item, icons before the words, Remove apart', () => {
  const picked: string[] = [];
  const items = moreMenuItems(seriesActionGroups(ADMIN), (id) => { picked.push(id); });
  assert.deepEqual(items.map((i) => i.heading ?? null), ['Reading', null, null, 'Chapters', null, null, 'Share', null, 'Admin', null, null, null, null, null]);
  assert.ok(items.every((i) => i.icon), 'an item has no icon');
  const remove = items.at(-1)!;
  assert.equal(remove.label, 'Remove from library');
  assert.ok(remove.danger && remove.divider, 'Remove from library is not set apart in red');
  assert.equal(items.find((i) => i.label === 'Archive slowly')?.hook, 'archive-slowly');
  void items[3].onSelect();
  assert.deepEqual(picked, ['findMissing']);
});

test('More as a sheet: headed groups of rows, the notes door a link, every row with its hook', () => {
  const html = renderToStaticMarkup(createElement(SeriesMoreSheet, {
    title: 'Walk Tale', groups: seriesActionGroups({ ...ADMIN, notes: { moments: 0, notes: 2 } }), notesHref: '/moments/?series=s1',
    onPick: () => {}, onClose: () => {},
  }));
  assert.match(html, /role="dialog" aria-modal="true" aria-label="Walk Tale"/, 'the sheet is not a named dialog');
  assert.match(html, /data-series-more-sheet/);
  for (const h of ['Reading', 'Chapters', 'Share', 'Admin']) assert.match(html, new RegExp(`<h3[^>]*>${h}</h3>`), `no ${h} heading`);
  // (next/link drops the slash before `?` outside the app, whose export keeps trailing slashes.)
  assert.match(html, /<a [^>]*data-menu-item="notes"[^>]*href="\/moments\/?\?series=s1"[^>]*>.*?2 notes<\/span><\/a>/, 'the notes door is not a link with its count');
  // The two keys that had attributes of their own under the cover keep them on their rows (walk49, heroArt).
  assert.match(html, /<button type="button"[^>]*data-menu-item="archive-slowly" data-archive-slowly=""[^>]*>/);
  assert.match(html, /<button type="button"[^>]*data-menu-item="new-banner" data-new-banner=""[^>]*>/);
  assert.match(html, /data-remove-series=""[^>]*>.*?Remove from library<\/span>/);
  assert.match(html, /class="[^"]*text-rose-300[^"]*"[^>]*data-menu-item="remove-series"/, 'Remove from library is not in red');
  // Over the bottom nav: its last row is not under the bar on a phone.
  assert.match(html, /pb-\[calc\(5\.75rem\+env\(safe-area-inset-bottom\)\)\]/, 'the sheet does not clear the bottom nav');
});

test('the page: four keys under the button, More by width, the sheet closed before its action, the counts asked on opening', () => {
  const page = code(read('app/series/page.tsx'));
  const keys = page.slice(page.indexOf('<div data-series-keys'), page.indexOf('const metaBits'));
  assert.ok(keys.length > 100, 'the key row is not where this test looks');
  const order = ['<FavouriteKey ', 'label={tr(\'Offline\')}', 'label={tr(\'List\')}', '<MoreKey '].map((k) => keys.indexOf(k));
  assert.ok(order.every((at, i) => at > 0 && (i === 0 || at > order[i - 1])), `the keys are not Favourite, Offline, List, More: ${order}`);
  assert.match(keys, /\{offlineKeyShown\(\{ nothingYet, desktop: isDesktop\(\) \}\) && \(/, 'the Offline key is not offlineKeyShown\'s');
  // Reintroduce the picker on the key's tap (`openOfflinePicker` for `saveAllOffline`): "the Offline key is not Save
  // all offline" fails -- one tap saved the whole series before the picker, and it still must.
  assert.match(keys, /offlineSavedCount\(offlineSaved, offlineTotal\).*tr\('Save all offline'\)/, 'the Offline key is not Save all offline');
  assert.match(keys, /onClick=\{offlineTotal > 0 \? showOfflineDownloads : \(\) => void saveAllOffline\(\)\}/, 'the Offline key is not Save all offline');
  assert.doesNotMatch(keys, /openOfflinePicker|disabled=\{offlineTotal/, 'the Offline key opens a picker or greys out while the chapters load');
  assert.match(keys, /label=\{tr\('List'\)\} title=\{tr\('Add to list'\)\} onClick=\{\(\) => setCollecting\(true\)\}/, 'List does not open Add to list');
  // The old stack is gone from under the cover.
  for (const old of ["tr('Find missing chapters')", "tr('Edit details')", "tr('Remove from library')", "tr('Rename folder')", "tr('New banner')", 'data-archive-slowly'])
    assert.ok(!keys.includes(old), `${old} is back under the cover`);
  assert.match(page, /if \(wide\) more\.openFrom\(el\);\s*else setMoreSheet\(true\);/, 'More is not a menu from lg up and a sheet below');
  assert.match(page, /onPick=\{\(a\) => \{ setMoreSheet\(false\); runAction\(a\); \}\}/, 'a row\'s dialog opens under the sheet');
  assert.match(page, /const more = useContextMenu\(\(\) => moreMenuItems\(moreGroups, runAction\), \{ label: title \}\);/);
  // The two count requests wait for More (they ran on every visit).
  assert.equal((page.match(/enabled: !!id && askedNotes,/g) ?? []).length, 2, 'the notes counts are asked for on every visit again');
  assert.match(page, /const openMore = \(el: HTMLElement\) => \{\s*setAskedNotes\(true\);/);
  // The browser walks find the supply line as the visible `button[aria-haspopup="dialog"].w-full` (walk49, walk491,
  // replaceWalk); from lg up the keys come first on the page, and List and a phone's More open dialogs. Reintroduce
  // `w-full` on a key: those walks open Add to collection instead of Sources & translations.
  const keysSrc = code(read('components/SeriesKeys.tsx'));
  for (const name of ['KEY', 'SMALL']) {
    const cls = new RegExp(`const ${name} = '([^']*)'`).exec(keysSrc)?.[1];
    assert.ok(cls !== undefined, `${name} is not where this test looks`);
    assert.doesNotMatch(cls!, /\bw-full\b/, `a key looks like the supply line to the walks (${name})`);
  }
  // Each item runs the page's own action.
  for (const [id, call] of [['remove', 'setDeleting(true)'], ['edit', "setEditing('details')"], ['rename', 'setRenaming(true)'], ['findMissing', 'setFindingMissing(true)'],
    ['archive', 'void archiveSlowly()'], ['newBanner', 'void newBanner()'], ['checkNew', 'void checkNow()'], ['markAllRead', 'void markAllRead()'],
    ['cover', 'setCoverPicker(true)'], ['chooseOffline', 'openOfflinePicker()']] as const) {
    assert.ok(page.includes(`case '${id}': ${call}; break;`), `${id} does not run ${call}`);
  }
});

test('single, selected, and all offline saves use the persistent queue and refresh when chapters commit', () => {
  // Reintroduce by calling `downloadChapter` from the page again: "doesNotMatch downloadChapter" fails, and a save
  // started there is lost on reload and invisible to Pause, Cancel and the Offline page.
  const page = code(read('app/series/page.tsx'));
  assert.match(page, /queueOfflineChapters\(ownerId, id,/);
  assert.match(page, /saveOffline\(\[bookId\]\)/);
  assert.match(page, /saveOffline\(saveable\.map\(/);
  assert.match(page, /if \(!todo\.length\) \{ toast\(tr\('Everything is already saved offline'\), 'success'\); return; \}\s*await saveOffline\(todo\.map\(b => b\.id\)\);/);
  // Using the filtered rows here would offer only the chapters this device already has.
  assert.match(page, /const todo = inReadingOrder\(catalog\.content\)\.filter\(b => !b\.pruned && !downloaded\.has\(b\.id\) && !queuedBookIds\.has\(b\.id\)\);/, 'Save all offline must queue missing chapters from the full catalog');
  assert.match(page, /<OfflineSelectionSheet[^>]*books=\{catalog\.content\} reading=\{pickerReading\}[\s\S]*?ascending=\{asc\} onSave=\{saveOffline\}/);
  assert.match(code(read('components/OfflineSelectionSheet.tsx')), /onSave\(todo\.map\(book => book\.id\)\)/);
  assert.doesNotMatch(page, /\bdownloadChapter\(/);
  assert.match(page, /window\.addEventListener\('uchiyomi-offline-chapters-changed', committed\)/);
  assert.match(page, /listDownloads\(ownerId\)/);
  assert.match(page, /const showOfflineDownloads = \(\) => router\.push\('\/downloads\/'\)/, 'the sticky header must not cover the group on mobile');
  assert.match(page, /job\.state === 'saving' && job\.pagesTotal > 0/);
  assert.match(page, /currentChapter \? tr\('\{done\}\/\{total\} pages'/);
  assert.match(page, /currentChapter && <span title=\{pageProgress\}[^>]+>\s*\{tr\('p\.\{n\}'/);
});

test('Choose chapters to save offline: under Chapters, only where the Offline key is drawn, and never greyed offline', () => {
  // Reintroduce by dropping `x.mayChooseOffline &&`: "the picker is offered on desktop" fails, where the chapters are
  // already files on this computer; drop `some &&`: a "Nothing yet" series offers a picker with nothing in it.
  assert.equal(shape(MEMBER).find((g) => g.startsWith('chapters')), undefined, 'the picker is offered on desktop');
  assert.deepEqual(shape({ ...MEMBER, mayChooseOffline: true }).find((g) => g.startsWith('chapters')), 'chapters: chooseOffline');
  assert.deepEqual(shape({ ...DOWNLOADER, mayChooseOffline: true }).find((g) => g.startsWith('chapters')), 'chapters: chooseOffline findMissing archive');
  assert.equal(shape({ ...MEMBER, mayChooseOffline: true, booksCount: 0 }).find((g) => g.startsWith('chapters')), undefined);
  const item = seriesActionGroups({ ...MEMBER, mayChooseOffline: true, offline: true }).find((g) => g.id === 'chapters')?.items[0];
  assert.deepEqual([item?.hook, item?.disabled, item?.label], ['choose-offline', undefined, 'Choose chapters to save offline']);
  const page = code(read('app/series/page.tsx'));
  assert.match(page, /mayChooseOffline: offlineKeyShown\(\{ nothingYet, desktop: isDesktop\(\) \}\)/);
  assert.match(page, /chooseOffline: !catalog \|\| !savedChapters/, 'the picker opens before the saved chapters are known');
});

test('Show hidden chapters: an admin\'s, under Chapters, only while a number is hidden (#240)', () => {
  // Reintroduce it for every admin: "a series with nothing hidden" fails; for a member: "a member is offered it" fails.
  const chapters = (x: SeriesActionsInput) => seriesActionGroups(x).find((g) => g.id === 'chapters')?.items ?? [];
  assert.ok(!chapters(ADMIN).some((i) => i.id === 'hidden'), 'a series with nothing hidden offers Show hidden chapters');
  const item = chapters({ ...ADMIN, hiddenChapters: 2 }).find((i) => i.id === 'hidden');
  assert.equal(item?.label, 'Show hidden chapters (2)');
  assert.equal(item?.danger, undefined, 'the way back is drawn as a delete');
  assert.equal(item?.hook, 'hidden-chapters');
  assert.ok(!chapters({ ...MEMBER, hiddenChapters: 2 }).some((i) => i.id === 'hidden'), 'a member is offered it');
  assert.equal(chapters({ ...ADMIN, hiddenChapters: 2, offline: true }).find((i) => i.id === 'hidden')?.disabled, true, 'greyed while offline');
});

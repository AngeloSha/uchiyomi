// Admin → Settings → 18+ filter, and the per-series "Always show" beside it.
//
// Read from source, like settingsConsole.test.ts. The server half (what the lists hide, the exemption, the
// sanitiser) is bff/test/adultFilter*.test.ts; this pins the three ways the page itself went wrong or could:
// a picker that hides what it configures, a double click that loses a toggle, and an edit dialog that
// clears an exemption it never showed. Every guard names the edit that makes it fail again.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'fs';
import { join } from 'path';
import { metaBody, seedMeta } from '../lib/seriesMeta';
import type { Series } from '../lib/types';

const ROOT = join(__dirname, '..');
const read = (p: string) => readFileSync(join(ROOT, p), 'utf8');
const code = (src: string): string =>
  src.replace(/\/\*[\s\S]*?\*\//g, '').split('\n').filter((l) => !l.trim().startsWith('//')).join('\n');
const section = (): string => {
  const src = code(read('components/AdminSettings.tsx'));
  const s = src.slice(src.indexOf('function AdultFilterSection('), src.indexOf('function SwitchWithMore('));
  assert.ok(s.length > 0, 'no AdultFilterSection');
  return s;
};

test('the section comes after Notifications, so the pinned order of the others is untouched', () => {
  // Reintroduce by rendering it anywhere above <NotificationsSection />: the four-section order that
  // settingsConsole.test.ts and run.mjs rely on would shift.
  const src = code(read('components/AdminSettings.tsx'));
  const grid = src.slice(src.indexOf('<ServerSection '));  // the grid from its first card (the section index is above it since the UI refresh)
  assert.ok(grid.indexOf('<NotificationsSection />') > 0, 'PREMISE: no Notifications section');
  assert.ok(grid.indexOf('<AdultFilterSection data={data} save={save} />') > grid.indexOf('<NotificationsSection />'),
    'the 18+ filter is not after Notifications');
});

test('the genre picker asks with the reveal on, so ticking an entry cannot hide its own chip', () => {
  // With "Show 18+" off, a genre ticked here is exactly what the listings stop returning, so a picker built
  // from them loses the chip the moment it is lit and it can never be unticked. Reintroduce by asking
  // `/api/genres/overview` as it is: the match below fails. And never an unconditional `?adult=1`
  // (lib/api.ts adds its own when the reveal is on; two copies read as hidden).
  const s = section();
  assert.match(s, /const revealed = \(path: string\) => \(adultShown\(\) \? path : `\$\{path\}\$\{path\.includes\('\?'\) \? '&' : '\?'\}adult=1`\);/,
    'the reveal-aware URL rule is gone');
  assert.match(s, /revealed\('\/api\/genres\/overview\?covers=1'\)/, 'the genre picker is built from the filtered list');
  assert.doesNotMatch(s, /\('\/api\/(?:sources|genres\/overview)[^']*adult=1'\)/, 'adult=1 is hard-coded');
  // Its own key: a revealed answer under a browsing screen's key is replayed to that screen.
  assert.match(s, /queryKey: \['genres-overview', 'all'\]/);
});

test('sources are not ticked here any more: each is rated on its own sheet (#256)', () => {
  // Since v0.73.0 the list these chips saved is a permission -- a source rated Adult only is refused to an account
  // limited below 18 -- so it is set where the source is (components/SourceSheet.tsx), and this section says where.
  // Reintroduce the chips: the first match fails; drop the pointer: the second does.
  const s = section();
  assert.doesNotMatch(s, /adultSources/, 'the source chips save the Adult only list from the 18+ filter again');
  assert.match(s, /data-source-ratings-note/, 'the 18+ filter no longer says where sources are rated');
});

test('a toggle is saved from local state, and a failed save puts the chip back', () => {
  // Toggled against `data` directly, two quick clicks each started from the list as it was before either
  // PATCH landed, and the second quietly undid the first. Reintroduce by
  // `onClick={() => save({ adultGenres: toggle(genres, g.key) })}` over `data.adult_genres`: fails.
  const s = section();
  assert.match(s, /const \[genres, setGenres\] = useState<string\[\]>/, 'the genre list is not held locally');
  assert.match(s, /onClick=\{\(\) => flip\('adultGenres', genres, setGenres, g\.key\)\}/);
  assert.match(s, /\.catch\(\(\) => \{ set\(list\); toast\(tr\('Could not save'\), 'error'\); \}\);/,
    'a failed save leaves the chip lit over a list that was not stored');
});

test('the edit dialog seeds "Always show" from the override and sends it on save', () => {
  // The route leaves the flag alone when the field is absent, so a dialog that did not know about it would
  // be harmless -- but one that sent `false` without seeding it would clear every exemption on a retitle.
  // Since v0.53.0 the dialog (components/SeriesEditor.tsx) seeds and sends through lib/seriesMeta.ts, driven here
  // with plain values. Reintroduce by seeding `adultExempt: false` there: "the switch is not seeded" fails.
  const base: Series = {
    id: 's_1', libraryId: 'lib', name: 'Kept', booksCount: 1, booksReadCount: 0, booksUnreadCount: 1, booksInProgressCount: 0,
    metadata: { title: 'Kept' },
    overrides: { title: null, summary: null, cover: null, banner: null, author: null, status: null, genres: null, ageRating: null, adultExempt: true },
  };
  assert.equal(seedMeta(base).adultExempt, true, 'the switch is not seeded from the override');
  assert.equal(seedMeta({ ...base, overrides: undefined }).adultExempt, false);
  // Every save carries it, a retitle included: the whole object goes up on each one.
  assert.equal(metaBody({ ...seedMeta(base), title: 'Renamed' }).adultExempt, true, 'the save does not send the flag');
  // And the switch is wired to that save, not to a copy of the flag of its own.
  const editor = read('components/SeriesEditor.tsx');
  assert.match(editor, /<SwitchRow label=\{tr\('Always show'\)\} on=\{meta\.adultExempt\}/, 'the switch does not show the seeded flag');
  assert.match(editor, /onChange=\{\(adultExempt\) => save\(\{ adultExempt \}\)\}/, 'flipping the switch does not save it');
});

test('libraries and genre scopes are saved from local state, and a failed save puts them back (#535)', () => {
  // The same two-quick-clicks rule as the genres. Reintroduce by saving `adultLibraries` from `data.adult_libraries`
  // directly, or by dropping either rollback: the matching assertion fails.
  const s = section();
  assert.match(s, /const \[ticked, setTicked\] = useState<string\[\]>/, 'the ticked libraries are not held locally');
  assert.match(s, /save\(\{ adultLibraries: next \}\)\.then\(\(\) => qc\.invalidateQueries\(\)\)\s*\.catch\(\(\) => \{ setTicked\(was\);/,
    'a tick leaves the library tabs stale, or a failed save leaves it lit');
  assert.match(s, /save\(\{ adultGenreLibraries: next \}\)[\s\S]*?\.catch\(\(\) => \{ setScopes\(was\);/, 'a failed scope save leaves it lit');
  // A scope is only kept for a genre still lit: one left behind by an unlit genre would come back with it, unseen.
  // Reintroduce by building `next` from every stored scope: the loop below is gone.
  assert.match(s, /for \(const g of genres\) \{\s*const l = g === k \? list : scopeOf\(g\);/);
  // The libraries already rated 18+ are named, since ticking them changes nothing. Reintroduce by dropping the note.
  assert.match(s, /data-adult-rated-note/);
});

test('every new string is in all eight locale files', () => {
  // settingsConsole.test.ts already scans AdminSettings.tsx; the dialog's two strings live in Edit details
  // (components/SeriesEditor.tsx since v0.53.0), which no locale test of its own reads. Reintroduce by deleting
  // "Always show" from public/locales/ar.json.
  const keys = [
    '18+ filter', 'No genres yet.', 'Always show',
    'A whole source is rated on its own sheet: Sources ▸ the source ▸ Age rating. Adult only also keeps it from accounts limited below 18.',
    'One series can be let through on its own page — Edit details ▸ “Always show”.',
    'Keep this series on the shelf while “Show 18+” is off, even if it or one of its genres is 18+.',
    // #535
    'A lit genre counts in every library. Pick libraries under it to count it only there, so a tag an 18+ library uses does not hide the same tag everywhere else.',
    'Libraries to keep off the shelf while “Show 18+” is off: every series in a lit library is treated as 18+. Unlike rating a library 18+, this does not stop accounts limited below 18 from opening them.',
    'All libraries',
  ];
  for (const k of keys) {
    assert.ok(['components/AdminSettings.tsx', 'components/SeriesEditor.tsx'].some((f) => read(f).includes(`tr('${k}')`)),
      `"${k}" is no longer rendered -- update this list`);
  }
  const files = readdirSync(join(ROOT, 'public/locales')).filter((f) => f.endsWith('.json'));
  assert.equal(files.length, 8);
  for (const f of files) {
    const d = JSON.parse(read(`public/locales/${f}`));
    const missing = keys.filter((k) => !(k in d) || !String(d[k]).trim() || d[k] === k);
    assert.deepEqual(missing, [], `${f} lacks (or copies the English of) ${missing.join(' | ')}`);
  }
});

test('the 18+ reveal still renders on Library and Home when only the 18+ filter has something to hide', () => {
  // AdultToggle renders on its own only when the account holds an 18+ LIBRARY. With genres or sources on the
  // 18+ filter and no such library, those series were hidden with no off switch on either page -- the
  // failure `alsoWhen` exists for (see discoverAdult.test.ts). Reintroduce by dropping
  // `alsoWhen={adultFilter}` from either page: "has no second reason" fails for it; by reading the flag from
  // anything but `/api/adult-filter`: "the hook" fails.
  const hook = code(read('components/AdultToggle.tsx'));
  // One query behind both hooks since #406 (useAdultHiding reads the server's switch from the same answer).
  assert.match(hook, /function useAdultFilter\(\) \{[\s\S]*?queryKey: \['adult-filter'\][\s\S]*?api<\{ configured: boolean; hiding\?: boolean \}>\('\/api\/adult-filter'\)/,
    'the hook no longer asks /api/adult-filter');
  assert.match(hook, /export function useAdultFilterConfigured\(\): boolean \{\s*return useAdultFilter\(\)\?\.configured === true;/);
  for (const [file, tag] of [['app/page.tsx', '<AdultToggle className="shrink-0" alsoWhen={adultFilter} />'], ['app/library/page.tsx', '<AdultToggle alsoWhen={adultFilter || device?.canReveal} />']]) {
    const src = code(read(file));
    assert.ok(src.includes('const adultFilter = useAdultFilterConfigured();'), `${file} does not ask whether the filter is configured`);
    assert.ok(src.includes(tag), `${file}'s reveal has no second reason, so a genre-only filter has no off switch there`);
  }
  // A save that changes the lists must refresh the answer, or the switch appears (or goes) only after
  // five minutes.
  assert.match(section(), /save\(\{ \[field\]: next \}\)\s*\.then\(\(\) => qc\.invalidateQueries\(\)\)/, 'a save does not refresh the reveal and the listings');
  assert.match(section(), /save\(\{ adultGenreLibraries: next \}\)\.then\(\(\) => qc\.invalidateQueries\(\)\)/, 'a scoped genre does not refresh the listings');
});

test("the server's own switch saves adultHiding, and the genre list goes while nothing is hidden (#406)", () => {
  // Reintroduce by rendering AdultFilterSection unconditionally: the genres that only decide what is hidden stay on
  // screen while the server hides nothing.
  const src = code(read('components/AdminSettings.tsx'));
  const row = src.slice(src.indexOf('function AdultHidingRow('), src.indexOf('function AdultFilterSection('));
  assert.ok(row.length > 0, 'no AdultHidingRow');
  assert.match(row, /save\(\{ adultHiding: next \}\)\.then\(\(\) => qc\.invalidateQueries\(\)\)/, 'a save that leaves every listing stale');
  assert.match(row, /on=\{data\.adult_hiding !== false\}/, 'a server from before the switch reads as hiding');
  assert.match(src, /<AdultHidingRow data=\{data\} save=\{save\} \/>[\s\S]{0,40}?\{data\.adult_hiding !== false && <AdultFilterSection data=\{data\} save=\{save\} \/>\}/);
});

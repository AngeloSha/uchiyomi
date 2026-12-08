// The reader's tap gesture, and the double-click that turned a page.
//
// The bug these cover: a single tap was acted on 40 ms BEFORE a second tap stopped counting as a double, so
// a double-click whose clicks were 260-300 ms apart zoomed AND turned the page. It was unreachable by a test
// while the two numbers lived inside a 1,300-line component, which is why lib/readerGesture.ts exists.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'fs';
import { join } from 'path';
import {
  TAP_WINDOW_MS, UNDO_WINDOW_MS, isTap, readTap, singleTapDelay, tapZone, undoLeft, undoWindow, isCatch, CATCH_MS,
} from '../lib/readerGesture';

const at = (t: number, x = 500, y = 400) => ({ x, y, t });
const tap = (t: number, x = 500) => ({ from: at(t, x), to: at(t + 30, x), width: 1000, lastTapAt: 0, doubleDetect: true });

test('a single tap may not act before a double can still arrive', () => {
  // The invariant the bug broke. Reintroduce by making the delay shorter than the window -- 260 against
  // 300, as it was -- and this fails with the exact overlap that let both actions run.
  assert.ok(singleTapDelay() >= TAP_WINDOW_MS, 'a tap must wait out the whole double-tap window');
});

test('the second tap of a pair zooms and nothing else', () => {
  const first = readTap(tap(1000));
  assert.equal(first.kind, 'single');
  // A second tap 280 ms later: inside the window, and -- because the first one has not acted yet -- the
  // only action this gesture produces.
  const second = readTap({ ...tap(1280 - 30), lastTapAt: 1000 });
  assert.equal(second.kind, 'double');
});

test('a tap just outside the window is a fresh single tap, not a double', () => {
  const r = readTap({ ...tap(1400 - 30), lastTapAt: 1000 });
  assert.equal(r.kind, 'single', '400 ms apart is two taps');
});

test('a mouse is never double-detected here', () => {
  // The OS owns the double-click interval; the reader listens for `dblclick` instead. Detecting it here as
  // well would zoom twice for one gesture -- straight back out again.
  const r = readTap({ ...tap(1280 - 30), lastTapAt: 1000, doubleDetect: false });
  assert.equal(r.kind, 'single');
});

test('a press that moved is a scroll, not a tap', () => {
  assert.equal(isTap(at(0, 500, 400), at(100, 500, 460)), false, 'dragged down the page');
  assert.equal(isTap(at(0, 500, 400), at(100, 508, 404)), true, 'a few pixels of wobble is still a tap');
});

test('a press that was held is a long press, not a tap', () => {
  assert.equal(isTap(at(0), at(TAP_WINDOW_MS + 1)), false);
});

// v0.61.0: tapZone takes the tap's height and the device's tap layout too (Reader → Tap zones). These two keep their
// cases, updated deliberately to the new arguments: the thirds are `auto` in paged mode, the default, unchanged.
test('the track is three zones, and the middle one is the chrome', () => {
  assert.equal(tapZone(100, 400, 1000, 800), 'back');
  assert.equal(tapZone(500, 400, 1000, 800), 'chrome');
  assert.equal(tapZone(900, 400, 1000, 800), 'forward');
  // Exactly on a boundary belongs to the middle: the edges are where a page turn is meant, and a tap that
  // lands on the line is not one.
  assert.equal(tapZone(300, 400, 1000, 800), 'chrome');
  assert.equal(tapZone(700, 400, 1000, 800), 'chrome');
});

test('a zero-width track does not divide by zero', () => {
  // Measured before layout, or in a headless test: answer the left edge rather than NaN, which would
  // compare false against every zone and silently drop the tap.
  assert.equal(tapZone(0, 0, 0, 0), 'back');
  for (const layout of ['auto', 'edges', 'lshape', 'kindle', 'off'] as const) {
    assert.ok(['back', 'forward', 'prev', 'next', 'chrome'].includes(tapZone(0, 0, 0, 0, layout)), `${layout} answers nothing on a zero-size track`);
  }
});

test('a dblclick takes back a click that has already acted, but not an old one', () => {
  // The mouse path: a slow OS double-click setting (Windows defaults to 500 ms) lets the single click act
  // first, so the reader undoes it when the browser finally says the two were one gesture.
  assert.equal(undoWindow(1000, 1000 + 480), true, 'a slow double-click is still one gesture');
  assert.equal(undoWindow(1000, 1000 + UNDO_WINDOW_MS + 1), false, 'a click from a minute ago stays done');
  assert.equal(undoWindow(null, 1000), false, 'nothing to take back');
});

test('a turn is held from progress for exactly as long as it can still be undone', () => {
  // The reader holds a tapped turn's progress for undoLeft ms. Were the hold shorter than the undo window,
  // a slow double-click could turn onto a chapter's last page, send "completed", and only then be undone.
  for (let d = 0; d <= UNDO_WINDOW_MS + 5; d++) {
    assert.equal(undoLeft(1000, 1000 + d) > 0, undoWindow(1000, 1000 + d), `disagree ${d} ms after the click`);
  }
  assert.equal(undoLeft(null, 1000), 0, 'nothing acted, nothing held');
  assert.equal(undoLeft(1000, 1000 + 200), UNDO_WINDOW_MS + 1 - 200);
});

test('a press right behind a double is the tail of that flurry, not a fresh single', () => {
  // Reintroduce by dropping the lastDoubleAt check: a triple-click zoomed, then turned a page 300 ms later.
  const behind = readTap({ ...tap(2000), lastDoubleAt: 1900 });
  assert.equal(behind.kind, 'none');
  const later = readTap({ ...tap(2000), lastDoubleAt: 1000 });
  assert.equal(later.kind, 'single', 'a press after the window is an ordinary tap again');
});

// ---- v0.61.0, Reader → Tap zones ----

/** v0.60's tapZone, kept here as the reference: `auto` must be exactly it. */
const oldThirds = (x: number, width: number) => {
  const w = Math.max(1, width);
  if (x < w * 0.3) return 'back';
  if (x > w * 0.7) return 'forward';
  return 'chrome';
};

test('Automatic is the reader as it was: the thirds when paged, the controls in the column', () => {
  // Reintroduce the thirds in the webtoon column under `auto`: the column starts turning on taps it never turned on.
  for (let x = 0; x <= 1000; x += 5) {
    for (const y of [0, 333, 500, 999]) {
      assert.equal(tapZone(x, y, 1000, 1000, 'auto', 'paged'), oldThirds(x, 1000), `paged (${x}, ${y})`);
      assert.equal(tapZone(x, y, 1000, 1000, 'auto', 'vertical'), 'chrome', `vertical (${x}, ${y})`);
    }
  }
  // And readTap with no layout given is Automatic in paged mode.
  const r = readTap({ from: at(1000, 100), to: at(1030, 100), width: 1000, lastTapAt: 0, doubleDetect: true });
  assert.deepEqual(r, { kind: 'single', zone: 'back', after: singleTapDelay() });
});

test('Edges are the thirds in both modes', () => {
  for (const mode of ['paged', 'vertical'] as const) {
    assert.equal(tapZone(100, 500, 1000, 1000, 'edges', mode), 'back');
    assert.equal(tapZone(500, 500, 1000, 1000, 'edges', mode), 'chrome');
    assert.equal(tapZone(900, 500, 1000, 1000, 'edges', mode), 'forward');
  }
});

/** A layout as its 3 x 3 grid, row by row: B back, F forward, P prev, N next, M the controls. */
const grid = (layout: 'lshape' | 'kindle' | 'off' | 'edges', mode: 'paged' | 'vertical' = 'paged') => {
  const letter = { back: 'B', forward: 'F', prev: 'P', next: 'N', chrome: 'M' } as const;
  return [0, 1, 2].map((r) => [0, 1, 2].map((c) => letter[tapZone(c * 300 + 150, r * 300 + 150, 900, 900, layout, mode)]).join('')).join('/');
};

test('the L shape and the Kindle-style map are Mihon\'s, and in reading order', () => {
  // Reintroduce physical zones for the L (back/forward): a right-to-left read turns forward from the top row.
  assert.equal(grid('lshape'), 'PPP/PMN/NNN');
  assert.equal(grid('lshape', 'vertical'), 'PPP/PMN/NNN', 'the L is the same in the column');
  assert.equal(grid('kindle'), 'MMM/PNN/PNN');
  assert.equal(grid('off'), 'MMM/MMM/MMM');
  assert.equal(grid('edges'), 'BMF/BMF/BMF');
  // readTap hands its height and layout on.
  const r = readTap({ from: { x: 450, y: 850, t: 1000 }, to: { x: 450, y: 850, t: 1030 }, width: 900, height: 900, layout: 'lshape', lastTapAt: 0, doubleDetect: true });
  assert.deepEqual(r, { kind: 'single', zone: 'next', after: singleTapDelay() });
});

test('the reader turns a physical zone through the track\'s direction and a reading-order zone as it is', () => {
  // runTap's mapping: back and forward are the page to the left and to the right (perform turns them through the
  // track's sign); prev and next are actions of their own. Reintroduce `perform(zone === 'back' ? 'prev' : 'next')`:
  // a right-to-left read turns backwards from the right edge.
  const src = readFileSync(join(__dirname, '..', 'app/reader/page.tsx'), 'utf8');
  assert.match(src, /perform\(zone === 'back' \? 'pageLeft' : zone === 'forward' \? 'pageRight' : zone, \{ tap: true \}\);/);
  assert.match(src, /const d = action === 'next' \? 1 : action === 'prev' \? -1 : \(action === 'pageRight' \? 1 : -1\) \* trackSign;/);
  // A tapped step down the column can be taken back by a double-click, and is held from progress until then.
  assert.match(src, /if \(o\.tap\) acted\.current = \{ kind: 'scroll', top: el\.scrollTop, at: Date\.now\(\) \};/);
  assert.match(src, /else if \(a\.kind === 'scroll' && el\) el\.scrollTo\(\{ top: a\.top \}\);/);
  assert.match(src, /const hold = a\?\.kind === 'turn' \|\| a\?\.kind === 'scroll' \? undoLeft\(a\.at, Date\.now\(\)\) : 0;/);
  // The sheet's sketch of each layout is the same map: physical (never mirrored by the Arabic interface), and on a
  // right-to-left track its left edge is drawn as going on, because it does. Seen in a browser: the Arabic sheet drew
  // every sketch mirrored. Reintroduce by dropping `dir="ltr"` or `rtlTrack` from TapSketch: this fails.
  const sheet = readFileSync(join(__dirname, '..', 'components/ReaderSettings.tsx'), 'utf8');
  assert.match(sheet, /<span aria-hidden dir="ltr" className="grid grid-cols-3/, 'the tap sketches mirror with the interface');
  assert.match(sheet, /const back = z === 'prev' \|\| \(z === 'back' && !rtlTrack\) \|\| \(z === 'forward' && rtlTrack\);/);
  assert.match(src, /rtlTrack=\{pagedRtl\}/, 'the sheet is not told which way the track runs');
});

test('a press during a fling is a catch, not a tap', () => {
  assert.equal(isCatch(1000, 1000 + CATCH_MS - 1), true);
  assert.equal(isCatch(1000, 1000 + CATCH_MS), false);
  assert.equal(isCatch(0, 5), false);
});

test('two quick taps on a page-turning edge are two taps, never a zoom', () => {
  // A thumb paging through a chapter taps the edge twice in a row. It used to zoom the page (which paged mode
  // could not pan) and swallow the first turn.
  const first = readTap(tap(1000, 100));
  assert.equal(first.kind, 'single');
  const second = readTap({ ...tap(1250 - 30, 100), lastTapAt: 1000, lastTapPoint: { x: 100, y: 400 } });
  assert.equal(second.kind, 'single', 'an edge double-tap is not a zoom');
  assert.equal((second as { zone: string }).zone, 'back');
});

test('two taps far apart in the middle are not a double-tap', () => {
  const second = readTap({ from: at(1250 - 30, 650, 400), to: at(1250, 650, 400), width: 1000, lastTapAt: 1000, lastTapPoint: { x: 350, y: 400 }, doubleDetect: true });
  assert.equal(second.kind, 'single');
  const near = readTap({ from: at(1250 - 30, 520, 400), to: at(1250, 520, 400), width: 1000, lastTapAt: 1000, lastTapPoint: { x: 500, y: 400 }, doubleDetect: true });
  assert.equal(near.kind, 'double', 'the same spot, in the middle, still zooms');
});

test('the reader wires these: a caught fling, a flushed first tap, a pan, the chapter note, a scrubber that stays', () => {
  const src = readFileSync(join(__dirname, '..', 'app/reader/page.tsx'), 'utf8');
  // A press that stops a fling is dropped; reintroduce by deleting the `caughtFling` early return and this fails.
  assert.match(src, /caughtFling\.current = e\.pointerType === 'touch' && isCatch\(lastMoved\.current, Date\.now\(\)\);/);
  assert.match(src, /if \(caughtFling\.current\) \{ caughtFling\.current = false; return; \}/);
  // A mouse's second click drops the first (the browser's dblclick owns the pair); a finger's runs it at once.
  assert.match(src, /if \(e\.pointerType === 'mouse'\) cancelPendingTap\(\); else flushPendingTap\(\);/);
  assert.match(src, /if \(lastPointer\.current !== 'mouse'\) return;/, 'a touch double-tap raised dblclick and zoomed a second time');
  // A zoomed paged page is dragged, not scrolled (scrolling is what turns the page).
  assert.match(src, /else if \(zoom > 1 && prefs\.mode === 'paged' && pointers\.current\.size === 1\) \{/);
  assert.match(src, /zoom > 1 \? 'touch-none overflow-x-hidden' : prefs\.pagedFitWidth \? 'touch-pan-x touch-pan-y overflow-x-auto' : 'touch-pan-x overflow-x-auto'/);
  // Crossing into another chapter in paged mode says so.
  assert.match(src, /setChapterNote\(activeChapter\?\.title \|\| tr\('Next chapter'\)\);/);
  assert.match(src, /was === null \|\| was === id \|\| prefs\.mode !== 'paged'/);
  // The bar does not time out under a finger that is dragging the slider.
  assert.match(src, /if \(!chrome \|\| showSettings \|\| scrubbing\) return;/);
  assert.match(src, /useEffect\(\(\) => \{ if \(!chrome\) setScrubbing\(false\); \}, \[chrome\]\);/);
  assert.match(src, /onPointerCancel=\{\(\) => setScrubbing\(false\)\} onBlur=\{\(\) => setScrubbing\(false\)\}/);
});

test('a zoomed webtoon column can be dragged sideways by a finger, not only up and down', () => {
  // Reported on a phone: zoomed in, the column moved up and down and never across. `touch-pan-y` alone forbids a touch
  // from scrolling the box sideways whatever its overflow says. Reintroduce by dropping `touch-pan-x`: this fails.
  const src = readFileSync(join(__dirname, '..', 'app/reader/page.tsx'), 'utf8');
  assert.match(src, /touch-pan-y overflow-y-auto overscroll-contain \$\{zoom > 1 \? 'touch-pan-x overflow-x-auto' : 'overflow-x-hidden'\}/);
});

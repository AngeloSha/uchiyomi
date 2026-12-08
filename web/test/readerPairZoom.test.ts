// #483: in paged mode with Double spreads, a zoom scaled each page of the pair about its OWN centre, so the two grew into
// each other and overlapped at the gutter. The pair now zooms as one picture: the slide's shared wrapper is scaled once
// (the pages inside it at scale 1), and a drag reaches as far as that scaled picture overhangs the screen. A single page
// is zoomed and dragged exactly as before. The reach runs here; the page's wiring is read from source, as
// v580Discover.test.ts reads its own.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'fs';
import { join } from 'path';
import { panReach } from '../lib/readerFit';

const ROOT = join(__dirname, '..');
const code = (src: string): string => src.replace(/\{\/\*[\s\S]*?\*\/\}/g, '').replace(/\/\*[\s\S]*?\*\//g, '')
  .split('\n').filter((l) => !l.trim().startsWith('//')).join('\n');
const PAGE = code(readFileSync(join(ROOT, 'app', 'reader', 'page.tsx'), 'utf8'));

/** Where the paged track's slide `s` sits: from its `slides.map` to the end of the track's slides. */
const SLIDE = PAGE.slice(PAGE.indexOf('{slides.map((slideIdxs, s) => {'), PAGE.indexOf('{ended && (', PAGE.indexOf('{slides.map((slideIdxs, s) => {')));

/**
 * Two pages `pw` wide with a `gap` between them, centred on a screen, zoomed by `z` the way the slide draws them: each
 * page scaled by `pageZoom` about its own centre, inside a wrapper scaled by `wrapZoom` about the screen's. Returns the
 * left page's right edge and the right page's left edge -- the gutter.
 */
function gutter(pw: number, gap: number, pageZoom: number, wrapZoom: number): { leftEnd: number; rightStart: number } {
  const lc = -(gap / 2 + pw / 2), rc = gap / 2 + pw / 2; // centres, from the screen's centre
  return { leftEnd: wrapZoom * (lc + (pageZoom * pw) / 2), rightStart: wrapZoom * (rc - (pageZoom * pw) / 2) };
}

test('a two-page slide zooms as one picture: the wrapper is scaled once and its pages at scale 1 (#483)', () => {
  // Reintroduce `const pageZoom = widthOnly ? 1 : zoom;` (each page scaled about its own centre): this fails.
  assert.match(SLIDE, /const pairZoom = !widthOnly && shown\.length === 2;\s*const pageZoom = widthOnly \|\| pairZoom \? 1 : zoom;/,
    'the pages of a pair are each scaled by the zoom');
  assert.match(SLIDE, /data-pair-zoom=\{pairZoom \? s : undefined\}/);
  assert.match(SLIDE, /zoom > 1 \? \{ translate: 'var\(--pan-x, 0px\) var\(--pan-y, 0px\)', \.\.\.\(pairZoom \? \{ scale: `\$\{zoom\}` \} : \{\}\) \}/,
    'the shared wrapper of a pair is not scaled by the zoom');
  // Every page of the slide takes its scale from pageZoom -- none from the zoom itself.
  assert.doesNotMatch(SLIDE, /scale\(\$\{zoom\}\)/, 'a page of the slide is still scaled by the zoom directly');
  assert.doesNotMatch(SLIDE, /zoom=\{zoom\}/, 'a page component of the slide is still handed the zoom directly');
  // What that does to the gutter, at 2x on two 400 px pages 4 px apart: scaled each about its own centre they overlap by
  // 796 px; scaled as one they keep the gutter, doubled with the rest of the picture.
  const apart = gutter(400, 4, 2, 1);
  assert.ok(apart.leftEnd > apart.rightStart, 'the model no longer shows the old overlap');
  const whole = gutter(400, 4, 1, 2);
  assert.equal(whole.rightStart - whole.leftEnd, 8);
});

test('a single-page slide is zoomed and dragged exactly as before', () => {
  // The old reach, for a page on its own: the zoom's growth of the screen.
  assert.deepEqual(panReach(2, { w: 1000, h: 800 }), { x: 500, y: 400 });
  assert.deepEqual(panReach(1, { w: 1000, h: 800 }), { x: 0, y: 0 });
  assert.match(SLIDE, /style=\{\{ transform: pageZoom !== 1 \? `scale\(\$\{pageZoom\}\)` : undefined \}\} filter=\{imgFilter\}/,
    'a plain page is no longer scaled by its zoom');
});

test("a pair's drag reaches as far as the scaled picture overhangs the screen, and no further", () => {
  // Two portrait pages filling 600 of a 1000 px wide screen, at 2x: 1200 x 1600 scaled -- 100 px over each side, 400 over
  // top and bottom. At 1.5x they are 900 wide: they still fit across, so there is no sideways drag at all.
  assert.deepEqual(panReach(2, { w: 1000, h: 800 }, { w: 1200, h: 1600 }), { x: 100, y: 400 });
  assert.deepEqual(panReach(1.5, { w: 1000, h: 800 }, { w: 900, h: 1200 }), { x: 0, y: 200 });
  // panBy measures the pair's wrapper on the slide in view and hands its scaled size to panReach.
  const panBy = PAGE.slice(PAGE.indexOf('const panBy = '), PAGE.indexOf('pan.current = { x, y };'));
  assert.match(panBy, /querySelector<HTMLElement>\(`\[data-pair-zoom="\$\{index\}"\]`\)/, 'panBy does not find the pair it drags');
  assert.match(panBy, /getBoundingClientRect\(\)/, "panBy does not measure the pair's scaled size");
  assert.match(panBy, /panReach\(zoom, \{ w: el\.clientWidth, h: el\.clientHeight \}, scaled\)/, "panBy's reach is not the scaled pair's");
});

// #464: "the Library drops frames in Firefox and Zen, fine in Chromium". With Reduce effects on, the Library at 1440 still
// scrolled at 35 fps in headless Firefox (it was 58 when #71 shipped the switch): every cover sliding under the still pointer
// took `:hover` and started its lift, glow and zoom, because Firefox keeps hover live during a scroll. Under the switch the
// grid now takes no hover while the page scrolls (54.6 fps, web/test/perf/README.md). This file pins the behaviour and its
// three halves: the mark, the CSS rule that reads it, and the Library page that installs it only under the switch.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'fs';
import { join } from 'path';
import { pauseHoverWhileScrolling, QUIET_MS } from '../lib/scrollHoverPause';

const ROOT = join(__dirname, '..');
const read = (p: string) => readFileSync(join(ROOT, p), 'utf8');

/** A window with hand-driven timers and listeners, and an element that only keeps attributes. */
function rig() {
  const listeners = new Map<string, Set<(e: unknown) => void>>();
  let now = 0;
  let nextId = 1;
  const timers = new Map<number, { at: number; fn: () => void }>();
  const win = {
    addEventListener: (t: string, fn: (e: unknown) => void) => { (listeners.get(t) ?? listeners.set(t, new Set()).get(t)!).add(fn); },
    removeEventListener: (t: string, fn: (e: unknown) => void) => { listeners.get(t)?.delete(fn); },
    setTimeout: (fn: () => void, ms: number) => { const id = nextId++; timers.set(id, { at: now + ms, fn }); return id; },
    clearTimeout: (id: number) => { timers.delete(id); },
  };
  const attrs = new Map<string, string>();
  const el = {
    setAttribute: (k: string, v: string) => { attrs.set(k, v); },
    removeAttribute: (k: string) => { attrs.delete(k); },
  };
  const fire = (t: string, e: unknown = {}) => { for (const fn of [...(listeners.get(t) ?? [])]) fn(e); };
  const advance = (ms: number) => {
    now += ms;
    for (const [id, t] of [...timers]) if (t.at <= now) { timers.delete(id); t.fn(); }
  };
  const count = () => [...listeners.values()].reduce((n, s) => n + s.size, 0);
  return { win, el, fire, advance, count, marked: () => attrs.has('data-scrolling') };
}

test('the grid is marked while the window scrolls, and let go once the scrolling pauses', () => {
  // Reintroduce by never clearing the mark (drop `timer = win.setTimeout(resume, QUIET_MS)`): "the grid stays without
  // hover after the scrolling stopped" fails -- the covers would never react to the pointer again until a mouse move.
  const r = rig();
  const off = pauseHoverWhileScrolling(r.win as never, () => r.el as never);
  assert.equal(r.marked(), false, 'the grid is marked before anything scrolled');
  r.fire('scroll');
  assert.equal(r.marked(), true, 'a scroll does not mark the grid: Firefox runs a hover transition for every cover it passes');
  // Each event pushes the end back: a wheel that keeps turning keeps the grid marked.
  for (let i = 0; i < 10; i++) { r.advance(QUIET_MS - 20); r.fire('scroll'); }
  assert.equal(r.marked(), true, 'the mark lapsed in the middle of a scroll');
  r.advance(QUIET_MS);
  assert.equal(r.marked(), false, 'the grid stays without hover after the scrolling stopped');
  off();
});

test('a hand on the mouse gives the hover back at once; the browser\'s own catch-up moves do not', () => {
  // Reintroduce by resuming on any pointermove (drop the movement check): "a still pointer's move ended the pause" fails
  // -- and in Firefox the pause would then end on the first frame of every scroll. Reintroduce by not listening to
  // pointermove: "a real move left the cover under the pointer dead" fails, and a click right after a scroll could miss.
  const r = rig();
  const off = pauseHoverWhileScrolling(r.win as never, () => r.el as never);
  r.fire('scroll');
  r.fire('pointermove', { movementX: 0, movementY: 0 });
  assert.equal(r.marked(), true, "a still pointer's move ended the pause");
  r.fire('pointermove', { movementX: 0, movementY: 3 });
  assert.equal(r.marked(), false, 'a real move left the cover under the pointer dead');
  off();
});

test('the target is asked for at the scroll, and the uninstall removes everything', () => {
  // The Library's grid mounts after its first page arrives, after the switch installed this. Reintroduce by reading the
  // target once at install: "a grid that mounted later is never marked" fails. Reintroduce by leaving the listeners on in
  // the uninstall: "the uninstall left listeners" fails -- the switch turned off would keep pausing the hover.
  const r = rig();
  let el: unknown = null;
  const off = pauseHoverWhileScrolling(r.win as never, () => el as never);
  r.fire('scroll');
  r.advance(QUIET_MS);
  el = r.el;
  r.fire('scroll');
  assert.equal(r.marked(), true, 'a grid that mounted later is never marked');
  off();
  assert.equal(r.marked(), false, 'the uninstall left the grid marked');
  assert.equal(r.count(), 0, 'the uninstall left listeners');
});

test('the scroll handler reads nothing from layout', () => {
  // Reintroduce by reading `window.scrollY` (or getBoundingClientRect) in onScroll: this fails, as idleWork.test.ts's list
  // of window scroll listeners would be the only other guard.
  const src = read('lib/scrollHoverPause.ts');
  const onScroll = src.match(/const onScroll = \(\) => \{[\s\S]*?\n  \};/)?.[0] ?? '';
  assert.ok(onScroll, 'the scroll handler moved');
  assert.doesNotMatch(onScroll, /scroll[XY]|pageYOffset|getBoundingClientRect|offset(Top|Height)|client(Top|Height)/,
    'the scroll handler reads layout: the browser finishes its style and layout on the spot every frame of a wheel');
  assert.match(src, /addEventListener\('scroll', onScroll, \{ passive: true \}\)/, 'the scroll listener is not passive');
});

test('the pause is the switch\'s: CSS keyed on html.reduce-effects, and the Library installs it only under the switch', () => {
  // Reintroduce by dropping `html.reduce-effects` from the rule, or passing `true` to the hook: the first or second check
  // fails -- by default a cover under the pointer mid-scroll lifts in Firefox as it always did (the look kept for #71).
  // Reintroduce by deleting the rule: the first check fails, and the mark does nothing.
  const css = read('app/globals.css');
  assert.match(css, /\nhtml\.reduce-effects \[data-library-grid\]\[data-scrolling\] \{ pointer-events: none; \}/,
    'the Reduce effects rule that drops the grid\'s pointer events while it scrolls is gone or no longer keyed on the switch');
  const page = read('app/library/page.tsx');
  assert.match(page, /const plain = useReduceEffects\(\);/);
  assert.match(page, /useHoverPauseWhileScrolling\(grid, plain\);/, 'the Library installs the pause on something other than the switch');
  assert.match(page, /<div ref=\{grid\} data-library-grid /, 'the pause is not on the Library\'s grid');
});

test('Discover pauses hover on passing cards while scrolling', () => {
  const hub = read('components/DiscoveryHub.tsx');
  assert.match(hub, /useHoverPauseWhileScrolling\(hub, true\)/);
  assert.match(hub, /ref=\{hub\} data-discovery-hub/);
  assert.match(read('app/globals.css'), /\[data-discovery-hub\]\[data-scrolling\] button\.group \{ pointer-events: none; \}/);
});

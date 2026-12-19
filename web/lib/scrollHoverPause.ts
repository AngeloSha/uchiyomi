'use client';
import { useEffect } from 'react';

/**
 * Under Reduce effects, the Library's grid takes no hover while the page scrolls (#464).
 *
 * "The Library drops frames in Firefox and Zen, fine in Chromium." Measured with web/test/perf/scroll.mjs on a 200-series
 * Library at 1440 in headless Firefox 162, with the switch ON: 35 fps, where #71 had left it at 58. With the grid's
 * pointer events off it scrolled at 54.6. The pointer sits over the covers while a wheel scrolls them, and Firefox keeps
 * its hover live during a scroll: every tile that slides under the still pointer gets `:hover` -- the lift, the glow (a
 * 40-px shadow), the cover's 1.07 zoom over 500 ms -- and loses it a few frames later, so a dozen of those transitions
 * run at once for as long as the wheel turns. Chromium updates hover only once a scroll is over, which fits the same page
 * being smooth there.
 *
 * So while the window scrolls, the grid is marked `data-scrolling`, and globals.css drops its pointer events under the
 * switch. The mark goes QUIET_MS after the last scroll event, or at once when the mouse really moves (a person aiming
 * at a cover), so a hover or a click that follows a scroll is never lost to it.
 *
 * ⚠️ Only under Reduce effects (the caller passes the switch). By default the hover is part of the look the owner kept
 * for #71, and in Firefox a tile under the pointer mid-scroll still lifts as it always did.
 * ⚠️ The handler reads nothing from layout (web/test/idleWork.test.ts): a read of scrollY in a scroll handler makes the
 * browser finish its style and layout on the spot, every frame a wheel turns.
 */

/** How long after the last scroll event the grid takes hover again. Under a person's reaction time to a still cover. */
export const QUIET_MS = 120;

type Win = Pick<Window, 'addEventListener' | 'removeEventListener' | 'setTimeout' | 'clearTimeout'>;

/**
 * Mark `target()` with `data-scrolling` while `win` scrolls. Returns the uninstall, which also lifts the mark.
 *
 * The target is asked for at each gesture rather than once: the Library's grid mounts only when its first page has
 * come, after the switch (and so this) is already in place.
 */
export function pauseHoverWhileScrolling(win: Win, target: () => HTMLElement | null): () => void {
  let marked: HTMLElement | null = null;
  let timer: ReturnType<Window['setTimeout']> | 0 = 0;
  const resume = () => {
    if (timer) { win.clearTimeout(timer); timer = 0; }
    if (marked) { marked.removeAttribute('data-scrolling'); marked = null; }
  };
  const onScroll = () => {
    if (!marked) {
      marked = target();
      marked?.setAttribute('data-scrolling', '');
    }
    if (timer) win.clearTimeout(timer);
    timer = win.setTimeout(resume, QUIET_MS);
  };
  // A move the browser makes up for a scroll (a pointer that stayed where it was) has no movement; a hand on the mouse does.
  const onMove = (e: PointerEvent) => { if (marked && (e.movementX || e.movementY)) resume(); };
  win.addEventListener('scroll', onScroll, { passive: true });
  win.addEventListener('pointermove', onMove as EventListener, { passive: true });
  return () => {
    win.removeEventListener('scroll', onScroll);
    win.removeEventListener('pointermove', onMove as EventListener);
    resume();
  };
}

/** `pauseHoverWhileScrolling` on the window, for as long as `on` (the Reduce effects switch) holds. */
export function useHoverPauseWhileScrolling(target: { current: HTMLElement | null }, on: boolean): void {
  useEffect(() => {
    if (!on) return;
    return pauseHoverWhileScrolling(window, () => target.current);
  }, [on, target]);
}

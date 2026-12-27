// Exercise Img's real ref and load handlers with a deterministic clock, as in profileSwitcherPortal.test.ts.
// Browsers report complete for broken images too. Neither failure nor an earlier URL is a decoded cover.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import vm from 'node:vm';
import * as jsx from 'react/jsx-runtime';
import { transformSync } from 'esbuild';
import { bustCover, withCoverBust } from '../lib/coverBust';

const read = (path: string) => readFileSync(join(__dirname, '..', 'components', path), 'utf8');
const code = transformSync(read('ui.tsx'), { loader: 'tsx', format: 'cjs', jsx: 'automatic', target: 'es2022' }).code;

function fixture() {
  let now = 0, hook = 0;
  let pending: { at: number; run: () => void } | undefined;
  let cleanup: (() => void) | undefined;
  let dependencies: unknown[] = [];
  const slots: any[] = [];
  const modules: Record<string, unknown> = {
    react: {
      useRef(initial: any) { return slots[hook++] ??= { current: initial }; },
      useCallback: (fn: unknown) => fn,
      useEffect(effect: () => (() => void) | undefined, deps: unknown[]) {
        if (deps.every((v, i) => v === dependencies[i]) && deps.length === dependencies.length) return;
        cleanup?.();
        dependencies = deps;
        cleanup = effect();
      },
      useState() {
        const i = hook++;
        return [slots[i], (value: unknown) => { slots[i] = value; }];
      },
    },
    'react/jsx-runtime': jsx, 'react-dom': {}, '@/lib/art': {}, '@/lib/layers': {}, '@/lib/i18n': {},
    '@/lib/coverBust': { withCoverBust }, '@/lib/effects': { useReduceEffects: () => false },
  };
  const module = { exports: {} as any };
  vm.runInNewContext(code, {
    module, exports: module.exports, performance: { now: () => now }, require: (name: string) => modules[name],
    setTimeout(run: () => void, ms: number) { return pending = { run, at: now + ms }; },
    clearTimeout(timer: typeof pending) { if (pending === timer) pending = undefined; },
  });
  return (time: number, coverRefresh?: number, id = 's') => {
    now = time;
    if (pending && pending.at <= now) {
      const { run } = pending;
      pending = undefined;
      run();
    }
    hook = 0;
    const tree = module.exports.Img({ src: '/img/series/' + id + '/thumb?v=2', instantIfReady: true, alt: '', coverRefresh });
    const [skeleton, image] = tree.props.children;
    return { skeleton: !!skeleton, image: image?.type === 'img' ? image.props : null };
  };
}

test('Library covers keep their sharpen-in; only saved covers may appear at once, and lazy images stay lazy', () => {
  // The sharpen-in is the default look (effects.test.ts). Reintroduce `instantIfReady` on a tile: on a fast network every
  // cover in the Library lands without it.
  const cards = read('cards.tsx');
  for (const component of ['SeriesTile', 'SeriesRow']) {
    const body = cards.split('export function ' + component + '(')[1].split('export function ')[0];
    assert.match(body, /<Img src=\{img.seriesThumb\(series.id\)\} coverRefresh=\{coverRefresh\} .*eager=\{eager\}/);
    assert.doesNotMatch(body, /instantIfReady/);
  }
  const render = fixture();
  const { image } = render(0);
  assert.equal(image.loading, 'lazy');
  image.ref({ complete: true, naturalWidth: 120 });
  assert.equal(render(0).skeleton, false);
  assert.doesNotMatch(render(0).image.className, /opacity-0|duration-700/);
  render(400).image.onLoad();
  assert.doesNotMatch(render(400).image.className, /duration-700/, 'a later load event must not replay the animation');
});

test('quick delivery skips the reveal while new art, slow loads and errors follow the current URL', () => {
  const render = fixture();
  const { image } = render(0);
  image.ref({ complete: false });
  render(12).image.onLoad();
  assert.doesNotMatch(render(12).image.className, /opacity-0|duration-700/);
  bustCover('s');
  const changed = render(400);
  assert.notEqual(changed.image.src, image.src);
  assert.equal(changed.skeleton, true);
  changed.image.ref({ complete: false });
  render(600).image.onLoad();
  assert.match(render(600).image.className, /duration-700.*opacity-100/);

  const broken = fixture();
  broken(0).image.ref({ complete: true, naturalWidth: 0 });
  assert.equal(broken(0).skeleton, true);
  broken(1).image.onError();
  assert.deepEqual(broken(1), { skeleton: false, image: null });
});

test('a Library cover retries once at the same URL, then waits for a pull without disturbing loaded covers', () => {
  const render = fixture();
  const first = render(0, 0).image;
  first.onError();
  assert.deepEqual(render(1, 0), { skeleton: true, image: null });
  assert.equal(render(100, 0).image, null);
  const retry = render(1000, 0).image;
  assert.equal(retry.src, first.src);
  assert.equal(retry.loading, 'lazy');
  retry.onError();
  assert.deepEqual(render(1001, 0), { skeleton: false, image: null });
  assert.equal(render(60000, 0).image, null);
  const pulled = render(60001, 1).image;
  assert.equal(pulled.src, first.src);
  pulled.ref({ complete: false });
  pulled.onLoad();
  assert.equal(render(60002, 2).skeleton, false);
  assert.equal(render(60002, 2).image.src, first.src);
});

test('a changed Library cover cancels a pending retry for the previous URL', () => {
  const render = fixture();
  render(0, 0, 'old').image.onError();
  assert.equal(render(1, 0, 'old').image, null);
  const next = render(100, 0, 'new').image;
  next.ref({ complete: true, naturalWidth: 400 });
  assert.equal(render(1000, 0, 'new').skeleton, false);
  assert.equal(render(1000, 0, 'new').image.src, next.src);
});

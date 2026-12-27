// When a page on screen gives way to its offline version (lib/connection.ts).
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { connectionStore, DROP_GRACE_MS } from '../lib/connection';

function rig(t: { mock: { timers: { enable: (o: { apis: ['setTimeout'] }) => void } } }, up = true) {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const events = new EventTarget();
  const net = { up };
  const store = connectionStore(() => events, () => net.up);
  const cut = () => { net.up = false; events.dispatchEvent(new Event('offline')); };
  const back = () => { net.up = true; events.dispatchEvent(new Event('online')); };
  return { store, cut, back };
}

test('a short drop leaves the page up', (t) => {
  const { store, cut, back } = rig(t);
  let told = 0;
  const off = store.subscribe(() => { told++; });
  cut();
  assert.equal(store.online(), true, 'the page was swapped the moment the network blinked');
  t.mock.timers.tick(DROP_GRACE_MS - 1);
  assert.equal(store.online(), true);
  back();
  t.mock.timers.tick(DROP_GRACE_MS * 2);
  assert.equal(store.online(), true, 'an old drop took the page down after the network was back');
  assert.ok(told >= 1);
  off();
});

test('a drop that lasts shows the offline page, and coming back is at once', (t) => {
  const { store, cut, back } = rig(t);
  let told = 0;
  const off = store.subscribe(() => { told++; });
  cut();
  t.mock.timers.tick(DROP_GRACE_MS);
  assert.equal(store.online(), false);
  assert.equal(told, 1, 'nothing told the page the network is gone');
  back();
  assert.equal(store.online(), true);
  assert.equal(told, 2);
  off();
});

test('a page opened offline is offline at once, and a grace never outlives the page it was for', (t) => {
  const cold = rig(t, false);
  assert.equal(cold.store.online(), false, 'before anything listens');
  const off = cold.store.subscribe(() => {});
  assert.equal(cold.store.online(), false, 'a cold start offline mounted the online page first');
  off();
});

test('leaving the page during a drop ends the grace', (t) => {
  const { store, cut } = rig(t);
  const off = store.subscribe(() => {});
  cut();
  off();
  assert.equal(store.online(), false, 'the next page opened offline would ask the server first');
});

test('losing the network does not switch On this device on in the address', () => {
  // Reintroduce the redirect while offline: back online, a reader with nothing saved is left on "No downloads yet".
  const src = readFileSync(new URL('../components/DeviceLibrary.tsx', import.meta.url), 'utf8');
  assert.doesNotMatch(src, /offline && !deviceOnly\(params\)\) router\.replace/);
});

test('saved chapters learn their 18+ rating wherever the app opens, not only in the Library', () => {
  // Reintroduce by leaving it to the Library: a chapter saved before v0.115.0 shows on offline Home with Show 18+ off.
  const src = readFileSync(new URL('../components/AppShell.tsx', import.meta.url), 'utf8');
  assert.match(src, /refreshOfflineSeriesMetadata\(chapters, cleanupOwner, stop\.signal\)/);
});

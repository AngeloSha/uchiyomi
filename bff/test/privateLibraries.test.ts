// PRIVATE_LIBRARIES (lib/contentScope.ts) is the operator's way to take private copies away: an unmistakable
// "off" wins, and a stray value must not -- the feature was on for every install before the switch existed.
// Pure; no database.
import test from 'node:test';
import assert from 'node:assert/strict';

process.env.DATABASE_URL ||= 'postgres://unused:unused@127.0.0.1:1/unused';
process.env.JWT_SECRET ||= 'test-secret-at-least-16-chars';
process.env.CONFIG_DIR ||= '/tmp/uchiyomi-test-config';
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { privateBackendSupported } = require('../src/lib/contentScope') as typeof import('../src/lib/contentScope');

const withEnv = (priv: string | undefined, backend: string | undefined, fn: () => void) => {
  const saved = [process.env.PRIVATE_LIBRARIES, process.env.LIBRARY_BACKEND];
  if (priv === undefined) delete process.env.PRIVATE_LIBRARIES; else process.env.PRIVATE_LIBRARIES = priv;
  if (backend === undefined) delete process.env.LIBRARY_BACKEND; else process.env.LIBRARY_BACKEND = backend;
  try { fn(); } finally {
    if (saved[0] === undefined) delete process.env.PRIVATE_LIBRARIES; else process.env.PRIVATE_LIBRARIES = saved[0];
    if (saved[1] === undefined) delete process.env.LIBRARY_BACKEND; else process.env.LIBRARY_BACKEND = saved[1];
  }
};

test('private libraries default on, and only an unmistakable off turns them off', () => {
  withEnv(undefined, 'owned', () => assert.equal(privateBackendSupported(), true));
  for (const off of ['off', '0', 'false', 'no', ' OFF ']) withEnv(off, 'owned', () => assert.equal(privateBackendSupported(), false));
  for (const on of ['on', '1', 'true', 'yes', 'typo']) withEnv(on, 'owned', () => assert.equal(privateBackendSupported(), true));
});

test('the Komga backend still refuses private copies whatever the switch says', () => {
  withEnv(undefined, 'komga', () => assert.equal(privateBackendSupported(), false));
  withEnv('on', 'komga', () => assert.equal(privateBackendSupported(), false));
});

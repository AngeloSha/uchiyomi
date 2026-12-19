// Exercise the hosted page's actual buttons and API calls. Only React's hook state and external
// boundaries are supplied here, as in authTransition.test.ts. No browser session is needed.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import vm from 'node:vm';
import { transformSync } from 'esbuild';
import * as jsxRuntime from 'react/jsx-runtime';
import * as mobile from '../lib/mobileSignIn';
import { ApiError } from '../lib/api';

// Reintroduce by hiding the "Sign in again" button after a 403 in app/mobile-sign-in/page.tsx: the sheet then has no way out.
test('a refused home profile can sign in again and confirm the replacement account', async () => {
  const state = 's'.repeat(43), codeChallenge = 'c'.repeat(43);
  const location = new URL(`https://reader.example/mobile-sign-in/?state=${state}&code_challenge=${codeChallenge}`);
  const callbacks: URL[] = [];
  const window = { location: { href: location.href, origin: location.origin, replace: (href: string) => callbacks.push(new URL(href)) } };
  let account: string | null = 'Home profile';
  const authorizations: string[] = [];
  const loginScreen = () => null;
  const auth = () => ({
    status: account ? 'authed' : 'anon', user: account && { id: account, username: account },
    leave: async () => { account = null; },
  });
  const api = async (path: string, opts: { expectedOwnerId: string; json: unknown }) => {
    assert.equal(path, '/auth/mobile/authorize');
    assert.equal(opts.expectedOwnerId, account);
    assert.deepEqual(opts.json, { state, codeChallenge });
    authorizations.push(opts.expectedOwnerId);
    if (account === 'Home profile') throw new ApiError(403, '{"error":"credential_required"}');
    return { code: 'a'.repeat(43) };
  };

  let slots: any[] = [], cursor = 0;
  const hooks = {
    useState(initial: unknown) {
      const i = cursor++;
      if (!(i in slots)) slots[i] = initial;
      return [slots[i], (value: unknown) => { slots[i] = value; }];
    },
    useRef(initial: unknown) { return hooks.useState({ current: initial })[0]; },
    useEffect(effect: () => void) {
      const i = cursor++;
      if (!(i in slots)) { slots[i] = true; effect(); }
    },
  };
  const modules: Record<string, unknown> = {
    react: hooks, 'react/jsx-runtime': jsxRuntime, '@/components/LoginScreen': { LoginScreen: loginScreen },
    '@/components/Brand': {}, '@/lib/auth': { useAuth: auth }, '@/lib/api': { api, ApiError },
    '@/lib/i18n': { t: (key: string, values?: { name: string }) => key.replace('{name}', values?.name ?? '') },
    '@/lib/mobileSignIn': mobile,
  };
  const { code } = transformSync(readFileSync(join(__dirname, '../app/mobile-sign-in/page.tsx'), 'utf8'),
    { format: 'cjs', loader: 'tsx', jsx: 'automatic' });
  const mod = { exports: {} as { default?: () => any } };
  vm.runInNewContext(code, { module: mod, exports: mod.exports, require: (id: string) => modules[id], URL, AbortController, window });

  function render(fn: () => any) { cursor = 0; return fn(); }
  function page() {
    slots = []; render(mod.exports.default!); // The mount effect reads the request from the current URL.
    return render(mod.exports.default!);
  }
  function findButton(tree: any, text: string): any {
    if (tree?.type === 'button' && tree.props.children === text) return tree;
    return [tree?.props?.children].flat().filter(Boolean).map(child => findButton(child, text)).find(Boolean);
  }
  const mountApproval = () => {
    const element = page();
    slots = [];
    return () => render(() => element.type(element.props));
  };
  async function press(button: any) {
    assert.ok(button, 'the requested action is available');
    button.props.onClick();
    await new Promise(resolve => setImmediate(resolve));
  }

  let approval = mountApproval();
  await press(findButton(approval(), 'Continue as Home profile'));
  assert.equal(findButton(approval(), 'Continue as Home profile'), undefined);
  await press(findButton(approval(), 'Sign in again'));
  const login = page();
  assert.equal(login.type, loginScreen);
  assert.equal(login.props.credentialsOnly, true);
  assert.equal(new URL(login.props.cancelHref).searchParams.get('state'), state);
  account = 'Reader'; // The password or OIDC flow restored a credential-bearing browser session.
  approval = mountApproval();
  assert.deepEqual(authorizations, ['Home profile'], 'signing in does not implicitly grant the app access');
  await press(findButton(approval(), 'Continue as Reader'));
  assert.deepEqual(authorizations, ['Home profile', 'Reader']);
  assert.deepEqual(Object.fromEntries(callbacks[0].searchParams), { code: 'a'.repeat(43), state, iss: location.origin });
});

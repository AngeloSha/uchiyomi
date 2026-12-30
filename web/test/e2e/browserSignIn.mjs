// The account page has password fields too. Only sign in on the current-password form.
export const LOGIN_FORM = 'form:has(input[autocomplete~="username"]):has(input[autocomplete="current-password"])';

// On first install providers.tsx reloads on controllerchange. Chromium can report network idle
// while the first form is still visible, and the worker can claim that document just before
// the reload. Wait for a navigation that actually started under the worker before touching it.
export async function openControlledReader(page, base) {
  await page.goto(base, { waitUntil: 'domcontentloaded', timeout: 60000 });
  await page.waitForFunction(() => !!navigator.serviceWorker.controller &&
    performance.getEntriesByType('navigation')[0]?.workerStart > 0, { timeout: 30000 });
}

// Fill the real form like a password manager, as in run.mjs. Leave account assertions and
// the server's sign-in cooldown to the caller. Each call submits exactly once.
export async function submitPasswordForm(page, username, password) {
  const submit = await page.waitForSelector(`${LOGIN_FORM} button[type="submit"]:enabled`, { visible: true, timeout: 30000 });
  const [response] = await Promise.all([
    page.waitForResponse((r) => new URL(r.url()).pathname === '/auth/login' && r.request().method() === 'POST', { timeout: 30000 }),
    submit.evaluate((button, username, password) => {
      button.form.querySelector('input[autocomplete~="username"]').value = username;
      button.form.querySelector('input[autocomplete="current-password"]').value = password;
      button.click();
    }, username, password),
  ]);
  return response;
}

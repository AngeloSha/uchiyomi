// Admin → Extensions' setup screen for the extension engine (v0.49.0, #72): the steps per platform, the wiring that
// makes "Check again" and the polling work, and the words in all eight languages.
//
// The steps are the part people copy from, so they are pinned line by line: the shipped names only (never the
// development stack's `yomi-suwayomi`), the switch on Compose rather than the old "empty SUWAYOMI_URL" advice, a
// command only where there is one to run, and never a translated command.
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync } from 'fs';
import { join } from 'path';
import {
  PLATFORM_CHIPS, STEP_TEXT, dataPlace, dataWarning, defaultPlatform, headline, lastTryLine, offSteps, onSteps, stillLine,
  type Headline, type Platform, type Step,
} from '../lib/engineSetup';
import { healthLinks } from '../lib/healthLinks';

const ROOT = join(__dirname, '..');
const read = (p: string) => readFileSync(join(ROOT, p), 'utf8');
/** The pinned engine, as bff/test/enginePins.test.ts holds every install mode to it (the desktop pin is the reference). */
const PIN: string = JSON.parse(read('../desktop/src/engine-pin.json')).version;
const code = (src: string): string =>
  src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\{\/\*[\s\S]*?\*\/\}/g, '').split('\n').filter((l) => !l.trim().startsWith('//')).join('\n');

const PLATFORMS: Platform[] = [...PLATFORM_CHIPS, 'desktop'];
const HEADLINES: Headline[] = ['switched_off', 'unset', 'unreachable'];
const everything = (): Array<{ where: string; step: Step }> => [
  ...PLATFORMS.flatMap((p) => HEADLINES.flatMap((h) => onSteps(p, h).map((step) => ({ where: `${p}/${h}`, step })))),
  ...PLATFORMS.flatMap((p) => offSteps(p).map((step) => ({ where: `${p}/off`, step }))),
];
/** Everything a step shows: its sentence, the literals in it, and its command. */
const shown = (s: Step) => [s.text, ...Object.values(s.vars ?? {}), s.command ?? ''].join(' ');

/**
 * Reintroduce the old advice as a step ("If you turned it off by emptying SUWAYOMI_URL, put that line back"), or
 * drop the EXTENSION_ENGINE line: the Compose case fails.
 */
test('switched off on Compose: take the switch line out and start it, never "empty SUWAYOMI_URL"', () => {
  const steps = onSteps('compose', 'switched_off');
  assert.deepEqual(steps.map((s) => s.command).filter(Boolean), ['EXTENSION_ENGINE=0', 'docker compose up -d']);
  for (const { where, step } of everything()) {
    assert.doesNotMatch(shown(step), /emptying SUWAYOMI_URL|put that line back/i, `${where}: the pre-v0.49.0 advice is back`);
  }
  // Not set up at all on Compose: an emptied SUWAYOMI_URL= line, or a file from before the engine was in it.
  const unset = onSteps('compose', 'unset');
  assert.equal(unset[0].vars?.name, 'SUWAYOMI_URL=');
  // The file for the install's layout, each told apart by the containers it runs (the docs2 finding): an install from
  // before v0.18.0 may run the external-database layout as docker-compose.yml, and the one-container file in its place
  // starts on a new, empty database. Reintroduce the one download for everyone: "only the one-container file" fails.
  const RAW = 'https://raw.githubusercontent.com/AngeloSha/uchiyomi/main/deploy';
  assert.deepEqual(unset.map((s) => s.command).filter((c) => c?.startsWith('curl')), [
    `curl -o docker-compose.yml ${RAW}/docker-compose.yml`,
    `curl -o docker-compose.yml ${RAW}/docker-compose.external-db.yml`,
    `curl -o docker-compose.yml ${RAW}/docker-compose.split.yml`,
  ], 'only the one-container file is offered, whatever the layout');
  for (const f of ['docker-compose.yml', 'docker-compose.external-db.yml', 'docker-compose.split.yml']) {
    assert.ok(existsSync(join(ROOT, '..', 'deploy', f)), `deploy/${f} is offered for download and is not in the repository`);
  }
  const ext = unset.find((s) => s.command?.endsWith('docker-compose.external-db.yml'));
  assert.deepEqual(ext?.vars, { app: 'uchiyomi', db: 'uchiyomi-db' }, 'the external-database layout is not named by its containers');
  assert.match(ext?.text ?? '', /Never use the one-container file in that case: it would start on a new, empty database\./, 'the empty-database trap is not said');
  assert.deepEqual(unset.find((s) => s.command?.endsWith('docker-compose.split.yml'))?.vars, { bff: 'uchiyomi-bff', web: 'uchiyomi-web', db: 'uchiyomi-db' });
  assert.match(unset[1].text, /or copy the engine’s lines from that file into yours/, 'adding the lines by hand is not offered');
  assert.equal(unset.at(-1)?.command, 'docker compose up -d');
  // Not answering: look, start, read the log -- all on the shipped container.
  assert.deepEqual(onSteps('compose', 'unreachable').map((s) => s.command),
    ['docker compose ps uchiyomi-suwayomi', 'docker compose up -d', 'docker compose logs --tail 50 uchiyomi-suwayomi']);
  // Turning it off: the one line, then the one command -- and the volume named, so nobody deletes it. Named the
  // way `docker volume ls` shows it: Compose puts the project's name in front, and a command naming the bare
  // `uchiyomi_suwayomi` makes a new, empty volume (the s11 review). Reintroduce the bare name: this fails.
  const off = offSteps('compose');
  assert.deepEqual(off.map((s) => s.command), ['EXTENSION_ENGINE=0', 'docker compose up -d']);
  assert.equal(off[1].vars?.volume, '<project>_uchiyomi_suwayomi', 'the volume is named without its Compose project prefix');
});

/**
 * Reintroduce `yomi-suwayomi` (the development stack's name) in any step: it exists on one machine, and every
 * shipped file and template says uchiyomi-suwayomi.
 */
test('every step names the shipped engine, never the development stack', () => {
  for (const { where, step } of everything()) {
    assert.doesNotMatch(shown(step), /(?<![\w-])yomi-(suwayomi|flaresolverr)/, `${where}: ${shown(step)}`);
    // A command someone pastes must never delete what it is warning about.
    assert.doesNotMatch(step.command ?? '', /down -v|volume rm|rm -rf/, `${where}: a command that deletes the engine's data`);
  }
  const unraid = onSteps('unraid', 'unset');
  assert.equal(unraid[0].vars?.name, 'uchiyomi-suwayomi', 'the Unraid template is named');
  assert.match(unraid[1].command ?? '', /chown 1000:1000 \/mnt\/user\/appdata\/uchiyomi-suwayomi$/, 'its folder is made writable for the engine first');
  // v0.73.0: the template asks for the engine's password, and Uchiyomi must send the same pair before it is pointed there.
  assert.deepEqual(unraid[2].vars, { user: 'SUWAYOMI_USERNAME', default: 'uchiyomi', password: 'SUWAYOMI_PASSWORD' }, 'the engine password is not carried over');
  assert.equal(unraid[3].command, 'http://YOUR-SERVER-IP:4567');
  const casaos = onSteps('casaos', 'switched_off');
  assert.match(casaos[1].command ?? '', /\/deploy\/casaos\/uchiyomi-suwayomi\.yml$/, 'the CasaOS add-on is the file to import');
  assert.equal(casaos[2].command, 'http://uchiyomi-suwayomi:4567');
});

test('Umbrel says it is not available, with nothing to run', () => {
  for (const h of HEADLINES) {
    const steps = onSteps('umbrel', h);
    assert.equal(steps.length, 1);
    assert.equal(steps[0].command, undefined);
    assert.match(steps[0].text, /^Not available on Umbrel/);
  }
  assert.equal(dataPlace('umbrel'), null, 'no data to warn about where it cannot run');
});

test('somewhere else: the shipped protections in one command, and what publishing its port opens', () => {
  // The engine answers anyone who reaches its port, and this command publishes it (the Compose file never does).
  // Reintroduce the command without its warning step: "says nothing about the open port" fails.
  const steps = onSteps('other', 'unset');
  const warn = steps.findIndex((s) => /no password of its own/.test(s.text));
  assert.equal(warn, 1, 'the docker run says nothing about the open port it publishes');
  assert.equal(steps[warn].vars?.port, '4567');
  assert.equal(steps[warn].command, undefined);
  const run = steps[0].command ?? '';
  for (const part of ['--memory=2048m', '-Xmx768m', 'MALLOC_ARENA_MAX=2', 'AUTO_DOWNLOAD_CHAPTERS=false', 'DOWNLOAD_AS_CBZ=true', 'WEB_UI_ENABLED=false',
    'FLARESOLVERR_ENABLED=true', '-v uchiyomi_suwayomi:/home/suwayomi/.local/share/Tachidesk', `ghcr.io/angelosha/uchiyomi:engine-${PIN}`]) {
    assert.ok(run.includes(part), `the docker run lacks ${part}`);
  }
});

test('the page opens on the platform the server guessed, and says which state it is in', () => {
  assert.equal(defaultPlatform({ platform: 'unraid' }), 'unraid');
  assert.equal(defaultPlatform({ platform: 'casaos' }), 'casaos');
  assert.equal(defaultPlatform({ platform: 'desktop' }), 'desktop');
  assert.equal(defaultPlatform({ platform: 'unknown' }), 'compose', 'an older compose file passes no clue');
  assert.equal(defaultPlatform({}), 'compose');
  assert.equal(headline({ configured: false, reachable: false, off: 'switch' }), 'switched_off');
  assert.equal(headline({ configured: false, reachable: false, off: 'unset' }), 'unset');
  assert.equal(headline({ configured: false, reachable: false }), 'unset');
  assert.equal(headline({ configured: true, reachable: false }), 'unreachable');
  assert.equal(headline({ configured: true, reachable: true }), 'ready');
  assert.equal(stillLine({ configured: true, reachable: false, error: 'suwayomi unreachable: fetch failed (ECONNREFUSED)' }),
    'Still no answer: suwayomi unreachable: fetch failed (ECONNREFUSED)');
  assert.match(stillLine({ configured: false, reachable: false, off: 'switch' }), /^Still off\./);
});

test('the data warning names the place and counts what is at stake', () => {
  assert.equal(dataPlace('compose'), '<project>_uchiyomi_suwayomi', 'the warning names a volume Compose never made');
  assert.equal(dataPlace('unraid'), '/mnt/user/appdata/uchiyomi-suwayomi');
  assert.equal(dataPlace('casaos'), '/DATA/AppData/uchiyomi-suwayomi');
  assert.match(dataWarning(1), /it keeps 1 series linked to its source/);
  assert.match(dataWarning(12), /it keeps 12 series linked to their source/);
  assert.match(dataWarning(0), /the link for every series you add through them/);
  for (const n of [0, 1, 12]) assert.ok(dataWarning(n).includes('{place}'), 'the place is filled in as code by the component');
});

/**
 * Reintroduce by dropping the interval (or the refetch in Check again): an engine someone just started never shows
 * up without a reload, and "polls" / "Check again refetches" fails.
 */
test('the card polls the status while it is looked at, and Check again refetches it', () => {
  const src = code(read('components/EngineSetup.tsx'));
  assert.match(src, /setInterval\(\(\) => \{\s*if \(document\.visibilityState === 'visible'\) void qc\.invalidateQueries\(\{ queryKey: \['ext-status'\] \}\);/, 'polls');
  assert.match(src, /await qc\.refetchQueries\(\{ queryKey: \['ext-status'\] \}\);/, 'Check again refetches');
  assert.match(src, /api\('\/api\/admin\/extensions\/solver', \{ json: \{\} \}\)/, 'Connect posts the solver route');
  // Commands are rendered as they are, inside code, and no command ever reaches tr().
  assert.match(src, /<code className="[^"]*">\{command\}<\/code>/, 'a command is not shown as code');
  assert.doesNotMatch(src, /tr\([^)]*command/, 'a command goes through tr()');
  assert.match(src, /\{withCode\(tr\(s\.text\), s\.vars\)\}/, 'a step is its translated sentence with its literals as code');
  // No motion of its own: the ring is ProgressRing's, which stops under Reduce effects and reduced motion.
  assert.match(src, /<ProgressRing size="bar" progress=\{waiting \? 'spin' : 'idle'\}/);
  assert.doesNotMatch(src, /animate-|@keyframes|motion\./, 'a custom animation the Reduce effects switch does not reach');
  assert.doesNotMatch(src, /rounded-full/, 'a capsule');
  // v0.53.0: a working engine's strip keeps the helper's Connect and the way to turn the engine off (a sheet, behind the
  // engine's ⋯ since round 2).
  // v0.54.0: the strip heads Admin → Sources.
  const panel = code(read('components/SourcesPanel.tsx'));
  assert.match(panel, /<EngineReady status=\{status\} desktop=\{isDesktop\(\)\} \/>/, 'the ready panel lost its helper line and Turning it off');
  const ready = src.slice(src.indexOf('export function EngineReady('));
  assert.match(ready, /\{!said\?\.ok && helper\?\.action === 'connect' && \(\s*<button[^>]*data-engine-connect>/, 'the helper has no Connect');
  assert.match(ready, /useContextMenu\(\(\) => \(desktop \? \[\] : \[\{ label: tr\('Turning it off'\), onSelect: \(\) => setShowOff\(true\) \}\]\)/, 'Turning it off is gone, or shows on desktop');
  assert.match(ready, /\{!desktop && \(\s*<button type="button" onClick=\{\(e\) => menu\.openFrom\(e\.currentTarget\)\}/, 'the ⋯ that holds Turning it off shows on desktop');
  assert.match(ready, /<Steps steps=\{offSteps\(platform\)\} \/>\s*<DataWarning platform=\{platform\} linked=\{status\.linkedSeries \?\? 0\} \/>/, 'turning it off lost its steps or the data warning');
});

/**
 * v0.49.1: "Last tried" named the last registration, so right after Check again on an engine that had stopped
 * answering after a good one it said "Last tried 3 hours ago", a success. The server now sends the last attempt and
 * how it went. Reintroduce by answering the plain line whatever the outcome: the first assertion fails; by reading
 * it outside the waiting card, or the old `lastTry` line in EngineSetup.tsx, the last one does.
 */
test('"Last tried" is the last attempt to reach the engine, and says when it did not answer', () => {
  const ago = new Date(Date.now() - 20_000).toISOString();
  assert.match(lastTryLine({ lastTry: ago, lastTryOk: false }), /^Last tried .+ · no answer$/, 'a try that got no answer reads as the plain line');
  assert.doesNotMatch(lastTryLine({ lastTry: ago, lastTryOk: true }), /no answer/);
  assert.match(lastTryLine({ lastTry: ago }), /^Last tried \S/, 'a server that sends no outcome gets the plain line');
  assert.equal(lastTryLine({ lastTry: null, lastTryOk: false }), '', 'no try, no line');
  const src = code(read('components/EngineSetup.tsx'));
  assert.match(src, /: waiting \? lastTryLine\(status\) \|\| null : null;/, 'the waiting card does not read the last try through lastTryLine');
});

test('the engine row on Health opens Admin → Sources, where the engine is', () => {
  // v0.54.0: the Extensions tab is part of Sources. Reintroduce `?tab=Extensions`: it lands there through the alias, but
  // this names the old address.
  assert.deepEqual(healthLinks('extension-engine', { title: 'Cloudflare helper', detail: '' } as any), [{ href: '/admin/?tab=Sources' }]);
});

/** Reintroduce by deleting any one of these keys from public/locales/ar.json: the test names it. */
test('every word of the setup screen is translated in all eight languages', () => {
  const keys = new Set<string>(STEP_TEXT);
  for (const f of ['components/EngineSetup.tsx', 'lib/engineSetup.ts']) {
    for (const m of code(read(f)).matchAll(/\btr\(\s*'((?:[^'\\]|\\.)*)'/g)) keys.add(m[1].replace(/\\'/g, "'"));
  }
  assert.ok(keys.size >= 50, `only ${keys.size} strings found -- the scan is broken`);
  const dir = join(ROOT, 'public/locales');
  const locales = readdirSync(dir).filter((f) => f.endsWith('.json'));
  assert.equal(locales.length, 8);
  for (const f of locales) {
    const d = JSON.parse(readFileSync(join(dir, f), 'utf8'));
    const missing = [...keys].filter((k) => !(k in d) || !String(d[k]).trim());
    assert.deepEqual(missing, [], `${missing.length} setup-screen strings are missing from ${f}: ${missing.slice(0, 6).join(' | ')}`);
    // A sentence left in English is untranslated; a single word may be the same word (French "Extensions").
    const english = [...keys].filter((k) => d[k] === k && /\s/.test(k));
    assert.deepEqual(english, [], `${f} keeps these in English: ${english.slice(0, 6).join(' | ')}`);
    for (const k of keys) {
      for (const ph of k.match(/\{[a-z]+\}/g) ?? []) assert.ok(String(d[k]).includes(ph), `${f}: "${k}" lost ${ph}`);
    }
  }
});

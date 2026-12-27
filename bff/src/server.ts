// ⚠️ FIRST. On desktop this writes the paths and settings into process.env that library.ts, customSites.ts and
// the source loader capture when they load; today they happen to import env (which imports this first) before
// reading anything, but that order is an accident this line stops relying on. A no-op on a server.
import './lib/desktop';
import { uploadSeriesRoutes } from './routes/upload';
import Fastify from 'fastify';
import { APP_ROUTER_OPTIONS } from './lib/httpLimits';
import { acceptEmptyChunkedBody } from './lib/emptyBody';
import cookie from '@fastify/cookie';
import cors from '@fastify/cors';
import helmet from '@fastify/helmet';
import jwt from '@fastify/jwt';
import rateLimit from '@fastify/rate-limit';
import compress from '@fastify/compress';
import { env, logLevel } from './env';
import { pool, q, one } from './lib/db';
import { runtime } from './lib/runtime';
import { reapStaleTemp } from './lib/fsAtomic';
import { startChapterZeros } from './lib/chapterZeros';
import { DL_ROOT } from './lib/library';
import { OWNED } from './lib/backend';
import { migrate } from './lib/migrate';
import { loadSources, loadCustomSites, loadBuiltins, listSources, loadSuwayomiSources, scheduleSuwayomiRetry, suwayomiConfigured } from './lib/sources';
import { scheduleFingerprintBackfill } from './lib/fingerprintJob';
import { schedulePageHashBackfill } from './lib/pageHashJob';
import { solverHealth } from './lib/health';
import { refreshHealthSummary } from './lib/healthSummary';
import { scheduleMatchCheck } from './lib/matchCheck';
import { startTitleWorks } from './lib/discoverIdentity';
import { scheduleMergeLeftovers } from './lib/mergeLeftovers';
import { scheduleAniListScores } from './lib/anilistScores';
import { initializeTitleLogoScan, startTitleLogoScan } from './lib/titleLogoScan';
import { initializeTitleExtractions, startTitleExtractions } from './lib/titleExtraction';
import { initializeTitleExtractionBatch, startTitleExtractionBatch } from './lib/titleExtractionBatch';
import { notifyAdmins } from './lib/push';
import { runSourceCheck } from './lib/sourceWatchdog';
import { runSweep } from './lib/updater';
import { behindCount, finishDownloadsOn, nextCooldownEnd as finishCooldownEnd, wantQuiet, FINISH_MINUTES, FINISH_PER_SERIES, FINISH_SWEEP_MAX } from './lib/finishDownloads';
import { refreshMissingRadars } from './lib/releaseRadar';
import { runRepair, setRepairNext, REPAIR_HOURS } from './lib/repair';
import { AFTER_NIGHTLY_AUTOFIX, autofixSettled, closeInterruptedAutofix, startAutofix } from './lib/autofix';
import { startArchive } from './lib/archive';
import { startHeroWarmup } from './lib/autoHero';
import { closeInterruptedFindRuns, findSettledWithin } from './lib/findSources';
import { loadUnstatedLang } from './lib/seriesLang';
import { refreshNoticesActive } from './lib/noticeSettings';
import { loadAdultSources } from './lib/visibility';
import { loadMangadexLangs } from './lib/sources/mangadexLangs';
import { runChapterCleanup, unpruneRestored } from './lib/chapterCleanup';
import { runExtensionMonitor } from './lib/extensionMonitor';
import { startEngineCacheKeeper } from './lib/sources/suwayomi/cache';
import { startSweeper } from './lib/imageCache';
import { pruneAudit } from './lib/audit';
import { pruneRing } from './lib/deviceRing';
import { startActivityLog, flushActivityLog } from './lib/activityLog';
import { runBackup, backupDelay, backupSettings, stampDelay } from './lib/backup';
import { firstRunFloor, DESKTOP_FLOORS } from './lib/desktop';
import { scoutTick, storeLook, SCOUT_TICK_MS } from './lib/sourceScout';
import { backupUpkeep, BACKUP_UPKEEP_MS } from './lib/backupExtensions';
import { KomgaError } from './lib/komga';
import { ZodError } from 'zod';
import { registerWebRoot, webRootConfigured } from './lib/webRoot';
import { addBaseCsp } from './lib/securityHeaders';
import { registerApiDocs } from './lib/apiDocs';
import { appVersion } from './lib/appVersion';
import { buildPayload, installFacts, sendPing } from './lib/installPing';
import authRoutes from './routes/auth';
import { trustProxyProblems, trustProxyWarnings, authenticate, requireAdmin } from './lib/auth';
import { loadNetworkSettings, localNetworksProblems, localNetworksWarnings, networkConfig, trustsPeer } from './lib/clientAddr';
import adminRoutes, { sweepImportBatches } from './routes/admin';
import catalogRoutes from './routes/catalog';
import imageRoutes, { authorizeImageRequest } from './routes/images';
import personalRoutes from './routes/personal';
import recommendationRoutes from './routes/recommendations';
import discoveryHubRoutes from './routes/discoveryHub';
import downloadRoutes from './routes/downloads';
import sourceRoutes, { jobBusy } from './routes/sources';
import opdsRoutes from './routes/opds';
import komgaCompatRoutes from './routes/komgaCompat';
import kosyncRoutes from './routes/kosync';
import externalReaderRoutes from './routes/externalReaders';
import { privateLibraryRoutes, privateResponseHeaders } from './routes/privateLibrary';
import { privateAdminContentGuard, privateAdminResponse } from './lib/privateAdmin';
import notifyRoutes from './routes/notify';
import translateRoutes from './routes/translate';
import { stopEngine } from './lib/translate/engine';
import commentRoutes from './routes/comments';
import { isDesktop } from './lib/desktop';
import { installDesktopGuards } from './lib/desktopGuard';
import { ensureDesktopUser } from './lib/desktopUser';
import { initialiseBulkChapterDeleteRuns } from './lib/bulkChapterDelete';
import { authFacts, authModeProblems, authModeWarnings } from './lib/authMode';

async function main() {
  // A TRUST_PROXY entry Fastify cannot read stops the server here, naming the entry, before the migrations run; one that
  // works but not as its author likely thinks is said at every start (lib/auth.ts trustProxyProblems, trustProxyWarnings).
  // Not on desktop, which trusts no proxy whatever is set (`trustProxy` below).
  // LOCAL_NETWORKS likewise (lib/clientAddr.ts): it decides who is at home, where a profile without a password opens.
  if (!isDesktop()) {
    const netProblems = [...trustProxyProblems(env.TRUST_PROXY), ...localNetworksProblems(env.LOCAL_NETWORKS, env.TRUST_PROXY)];
    if (netProblems.length) {
      for (const p of netProblems) console.error(`[net] ${p}`);
      process.exit(1);
    }
  } else if (env.LOCAL_NETWORKS.trim()) {
    console.warn('[net] Uchiyomi Desktop is reached from this computer alone: LOCAL_NETWORKS is ignored.');
  }
  await migrate();
  await initializeTitleLogoScan();
  await initializeTitleExtractions();
  await initializeTitleExtractionBatch();
  // What Admin -> Settings -> Server -> Home network saved, where the environment does not say (lib/clientAddr.ts),
  // before any request is judged by it; then what is in force, said once.
  if (!isDesktop()) {
    await loadNetworkSettings();
    const net = networkConfig();
    for (const w of [...trustProxyWarnings(net.trustedProxies.value), ...localNetworksWarnings(net.localNetworks.value, net.trustedProxies.value)]) {
      console.warn(`[net] ${w}`);
    }
  }
  // v0.63.0 (#208, lib/authMode.ts): a sign-in mode that cannot work stops the server here and says why, before any
  // route exists -- a typo in AUTH_MODE must never leave the password routes open behind an operator who thinks them
  // closed -- and SSO-only mode says what it changes at every start.
  const authProblems = authModeProblems(authFacts(!!(await one('SELECT 1 FROM users LIMIT 1'))));
  if (authProblems.length) {
    for (const p of authProblems) console.error(`[auth] ${p}`);
    process.exit(1);
  }
  for (const w of await authModeWarnings()) console.warn(`[auth] ${w}`);
  // The language of sources and series that do not say (lib/lang.ts), before anything compares languages. A
  // database that cannot be read here leaves English, the default, and never stops the boot.
  await loadUnstatedLang().catch((e) => console.warn(`[lang] could not read the unstated language: ${(e as Error)?.message || e}`));
  // Whether any notice-chapter switch is on (lib/noticeChapters.ts), before the first query is built: while none is,
  // every query is the one the previous release ran. Unreadable leaves them off, as they were before the feature.
  await refreshNoticesActive().catch((e) => console.warn(`[notices] could not read the switches: ${(e as Error)?.message || e}`));
  // The sources the admin rated Adult only (lib/visibility.ts sourceRatedAdult), before anything asks which sources an
  // account may reach. Unreadable, the first read of the 18+ lists loads them.
  await loadAdultSources().catch((e) => console.warn(`[adult] could not read the sources rated Adult only: ${(e as Error)?.message || e}`));
  // A Find other sources run still `running` belonged to the process that just went away (v0.49.1): say so.
  await closeInterruptedFindRuns().catch((e) => console.warn(`[find] could not close interrupted runs: ${(e as Error)?.message || e}`));
  // v0.55.0: a Fix everything run the last process was in the middle of (lib/autofix.ts) reads `interrupted`, not running.
  await closeInterruptedAutofix(null).catch((e) => console.warn(`[autofix] could not close interrupted runs: ${(e as Error)?.message || e}`));
  // A destructive bulk run is persisted. Anything a previous process left running is made explicitly interrupted
  // before routes can accept a new run; completed and partial results remain readable after a restart. This belongs
  // on the real boot path, not in the admin route plugin: documentation tests register routes without a database.
  await initialiseBulkChapterDeleteRuns();
  // Desktop: the one local account the window signs in as (lib/desktopUser.ts). There is no setup screen.
  if (isDesktop()) await ensureDesktopUser();
  // What finished downloading in the last day, back into the Downloads view, and every chapter from here on
  // written down (lib/activityLog.ts). Before any download can start, so nothing lands ahead of the day it
  // restores. A database that cannot be read here costs the view its yesterday, never the boot.
  await startActivityLog().then(
    (n) => { if (n) console.log(`[activity] ${n} finished download(s) from the last day restored`); },
    (e) => console.warn(`[activity] could not read the download log: ${(e as Error)?.message || e}`),
  );
  // The MangaDex languages besides English an admin turned on (v0.52.0, #123), which loadBuiltins registers. A
  // database that cannot be read here leaves English alone, and never stops the boot.
  await loadMangadexLangs().catch((e) => console.warn(`[sources] could not read the MangaDex languages: ${(e as Error)?.message || e}`));
  const bi = loadBuiltins(); // always-on built-ins bundled in the core (MangaDex, one adapter per language)
  const ls = loadSources(); // bespoke source plugins from SOURCES_DIR (the optional pack)
  const cs = loadCustomSites(); // user-added engine sites from /config/sites.json (built via the in-core engines)
  // Extension sources from an optional Suwayomi server. Fails soft: unset or unreachable just means none.
  const sw = await loadSuwayomiSources();
  const swNote = sw.configured ? `, ${sw.registered} extension${sw.reachable ? '' : ' (engine still starting)'}` : '';
  // The engine is a JVM and is usually still booting when we get here, so keep trying in the background
  // rather than leaving the feature switched off until someone notices and reloads.
  if (sw.configured && !sw.reachable) scheduleSuwayomiRetry();
  console.log(`[sources] ${listSources().length} source(s) available (${bi} built-in, ${ls.loaded} pack, ${cs} custom${swNote})`);

  const app = Fastify({
    // LOG_LEVEL (env.ts logLevelOf): `info` in production unless the operator says otherwise.
    logger: { level: logLevel, redact: [
      'req.headers.authorization', 'req.headers.cookie',
      'req.headers["x-auth-user"]', 'req.headers["x-auth-key"]',
    ] },
    // Desktop: nothing sits in front of the app, so a forwarded-for header is only ever something a local
    // process made up. Elsewhere only the trusted proxies may set it (TRUST_PROXY, or Admin -> Settings): trusting every
    // peer let a client on the app port choose its own address for the rate limits. Reintroduce `true`:
    // trustProxy.test.ts sees 14 sign-ins with rotating X-Forwarded-For all answered 401, none 429. A function rather
    // than the list, so a save on the settings page is in force at the next request (lib/clientAddr.ts trustsPeer).
    trustProxy: isDesktop() ? false : trustsPeer,
    bodyLimit: 2 * 1024 * 1024,
    routerOptions: APP_ROUTER_OPTIONS,
  });
  acceptEmptyChunkedBody(app);

  await app.register(helmet, { contentSecurityPolicy: false, crossOriginResourcePolicy: false });
  // helmet's own policy stays off (its defaults would block the static export's inline scripts); the directives that
  // cost the app nothing are sent instead, on every response (lib/securityHeaders.ts).
  addBaseCsp(app);
  await app.register(cors, { origin: env.PUBLIC_ORIGIN, credentials: true });
  await app.register(cookie);
  await app.register(jwt, { secret: env.JWT_SECRET });
  await app.register(rateLimit, { global: false });
  app.addHook('onSend', async (req, reply, payload) => {
    await privateResponseHeaders(req, reply);
    return payload;
  });
  // Content plugins cannot gain access to another account's private records merely by using an admin URL.
  app.addHook('preHandler', async (req, reply) => {
    if (!/^\/api\/admin(?:\/|$)/.test(req.url.split('?')[0])) return;
    return authenticate(req, reply);
  });
  app.addHook('preHandler', async (req, reply) => {
    if (!/^\/api\/admin(?:\/|$)/.test(req.url.split('?')[0])) return;
    return requireAdmin(req, reply);
  });
  app.addHook('preHandler', async (req, reply) => {
    if (!/^\/api\/admin(?:\/|$)/.test(req.url.split('?')[0])) return;
    return privateAdminContentGuard(req, reply);
  });
  app.addHook('preSerialization', privateAdminResponse);
  /**
   * The single-container layout has no nginx in front of it, and nginx was the only thing compressing
   * anything: `gzip_types text/css application/javascript application/json image/svg+xml
   * application/manifest+json` with `gzip_min_length 1024` (web/nginx.conf:30-32). Without this, the
   * all-in-one image ships 736 KB of JS and CSS on a cold load where the split layout shipped 261 KB, and
   * every API response goes out uncompressed too -- `application/json` was in that list.
   *
   * No explicit type list: the plugin compresses whatever mime-db marks compressible, which is a superset
   * of nginx's five and includes text/html, which nginx only covered implicitly. Brotli is offered first
   * and is something nginx never had here at all -- `nginx:1.27-alpine` ships no brotli module.
   *
   * `@fastify/compress` also sets `Vary: Accept-Encoding`, which nginx did NOT: it ran `gzip on` with no
   * `gzip_vary`, so a shared cache in front of it could hand a gzipped body to a client that never asked
   * for one. This is parity plus that fix.
   */
  // The threshold only bites on buffered replies, which is nearly all of the API: static files are streamed
  // by @fastify/static with no Content-Length, so those are compressed whatever their size. nginx skipped
  // anything under 1 KB; the difference is a few bytes of gzip framing on the handful of tiny assets.
  await app.register(compress, { threshold: 1024, encodings: ['br', 'gzip', 'deflate'] });

  // Desktop only: the Host allowlist (DNS rebinding) and the hidden routes, as one root onRequest hook that runs
  // ahead of every route, /livez included, and of every plugin's own auth (lib/desktopGuard.ts).
  if (isDesktop()) installDesktopGuards(app);

  /**
   * Liveness, deliberately separate from readiness.
   *
   * `/healthz` below runs `SELECT 1`, which is the right answer for "should traffic be sent here" and the
   * wrong one for a container healthcheck: in the split layout nginx answered /healthz itself and stayed
   * healthy through a database outage, still serving the shell so the app could render an error. Pointing
   * the Docker healthcheck at a database probe means one Postgres blip marks the whole app unhealthy.
   */
  app.get('/livez', async () => ({ ok: true }));

  app.get('/healthz', async (_req, reply) => {
    try {
      await pool.query('SELECT 1');
    } catch {
      return reply.code(503).send({ ok: false, db: false });
    }
    return { ok: true };
  });

  // BEFORE the routes, not after. Fastify resolves a route's error handler from the encapsulation context
  // that existed when the route was registered, and every `await app.register(...)` below loads immediately.
  // Set afterwards, this whole function was dead: routes fell through to Fastify's default handler, which
  // replies with the raw `err.message`. So the sanitising branch never sanitised anything, and a failed
  // `schema.parse()` returned 500 with the entire ZodError -- field names, expected types and all -- to any
  // client that sent a malformed body.
  app.setErrorHandler((err, req, reply) => {
    if (err instanceof KomgaError) {
      const code = err.status >= 400 && err.status < 600 ? err.status : 502;
      return reply.code(code).send({ error: 'komga', status: err.status });
    }
    // A schema rejection is the client's mistake, not the server's. Most routes use safeParse and answer
    // 400 themselves; the ones that call .parse() throw, and without this they answered 500.
    if (err instanceof ZodError) {
      return reply.code(400).send({
        error: 'bad_request',
        fields: err.issues.map((i) => i.path.join('.')).filter(Boolean),
      });
    }
    const status = (err as any).statusCode || 500;
    if (status >= 500) req.log.error(err);
    // fastify 5 types the handler's error as unknown, so the message needs the same narrowing statusCode gets
    return reply.code(status).send({ error: status >= 500 ? 'internal' : (err as Error).message || 'error' });
  });

  // Byte-serving auth for the WHOLE /img/ prefix, at the root, so it cannot be opted out of.
  //
  // This guard used to be a preHandler inside imageRoutes. Fastify encapsulates hooks, so it covered only
  // the routes that plugin happened to register -- meaning the way to serve unauthenticated image bytes was
  // simply to add a new plugin. Registered here it applies to every /img/ route regardless of which plugin
  // owns it, and a plugin that forgets auth inherits it instead of escaping it.
  app.addHook('preHandler', async (req, reply) => {
    if (!req.url.startsWith('/img/')) return;
    return authorizeImageRequest(app, req, reply);
  });

  await app.register(authRoutes);
  await app.register(adminRoutes);
  // Notification targets (#70): admin-only, with its own hooks, like admin.ts.
  await app.register(notifyRoutes);
  await app.register(catalogRoutes);
  await app.register(imageRoutes);
  await app.register(personalRoutes);
  await app.register(privateLibraryRoutes);
  await app.register(recommendationRoutes);
  await app.register(discoveryHubRoutes);
  await app.register(downloadRoutes);
  await app.register(uploadSeriesRoutes);
  await app.register(sourceRoutes);
  // Translated pages (v0.85.0): answers "off" until an admin downloads the engine and turns it on. Hidden on desktop
  // (DESKTOP_HIDDEN_ROUTES), whose server runs inside the app, where the engine's processes cannot (docs/DESKTOP.md).
  await app.register(translateRoutes);
  // Chapter comments and reactions (v0.87.0): everywhere, as every plugin is; desktop answers 404 for them (lib/desktop.ts).
  await app.register(commentRoutes);
  // Neither OPDS nor the Komga-compatible API exists on desktop: both are for OTHER devices reading this
  // library, and the desktop server is reachable from this PC only (they return with "Share with my phone").
  if (!isDesktop()) await app.register(opdsRoutes);
  // The Komga-compatible API for Mihon's Komga extension + tracker. Its own auth hook (API tokens and the
  // UCHIYOMI-SESSION cookie), encapsulated like OPDS: the cookie is honoured by these routes and nowhere else.
  if (!isDesktop()) await app.register(komgaCompatRoutes);
  if (!isDesktop()) await app.register(kosyncRoutes);
  if (!isDesktop()) await app.register(externalReaderRoutes);
  // The interactive API reference, BEFORE the web root: registerWebRoot installs the not-found handler that
  // serves the app shell for any unknown path, and a route added after it would still work, but its
  // static assets under /api/docs/ would not be found by the UI in the same way. Unauthenticated on
  // purpose -- every route name is already public in docs/api.md and the spec holds no secrets.
  await registerApiDocs(app);

  // The web app, when it is packaged into this image. Registered after every API route so a path collision
  // can only ever go the safe way. Unset WEB_ROOT and this is a no-op: nginx keeps serving it as before.
  await registerWebRoot(app);

  startSweeper();
  // v0.69.1: the refusal rows an outside caller can write stay bounded (lib/audit.ts pruneAudit, refusals only -- the
  // rest of audit_log is evidence other code reads back). Shortly after boot, then once a day.
  const pruneRefusals = () => {
    pruneAudit().catch((e) => app.log.warn({ err: e }, 'audit prune failed'));
    // And the device keyring's entries whose session has ended (lib/deviceRing.ts): they open nothing meanwhile.
    pruneRing().catch((e) => app.log.warn({ err: e }, 'device ring prune failed'));
  };
  setTimeout(pruneRefusals, 10 * 60_000).unref();
  setInterval(pruneRefusals, 24 * 60 * 60_000).unref();

  // Periodic new-chapter check (owned mode), self-rescheduling so the admin can change the interval live.
  // ⚠️ `OWNED`, never `LIBRARY_BACKEND === 'owned'`: the all-in-one image and the Unraid template do not set
  // the variable, and unset means owned everywhere else (lib/backend.ts). Written as `=== 'owned'`, this check
  // and the nightly repair below simply never started on those installs -- every followed series waited for
  // someone to press Run now. backendGate.test.ts refuses the old spelling anywhere in src/.
  if (OWNED) {
    const tick = async () => {
      let hours = 6;
      let retryIn = 0;
      try {
        const s = await pool.query('SELECT updater_hours, update_smart FROM server_settings WHERE id = 1');
        hours = Math.min(168, Math.max(1, s.rows[0]?.updater_hours || 6));
        // v0.61.0: Admin -> Settings "Smart update checks" (off by default), read every tick so the switch applies to
        // the next sweep: only THIS sweep rests the quiet series (lib/releaseRadar.ts isDue). Run now, Check now and
        // everything else a person starts asks every series it means to. Reintroduce by passing it always: "the
        // scheduled sweep is smart only while the switch is on" in smartSweep.int.test.ts finds it unconditional.
        const smart = s.rows[0]?.update_smart === true ? { hoursMs: hours * 3_600_000 } : null;
        // ⚠️ Never beside a repair. Both download into the same series folders and both write lib_books for
        // what landed, so a chapter the repair is replacing could be the very file this sweep scans, and two
        // persistScans racing one folder mint rows twice. `runSweep` refuses on its own, but a refusal here
        // would be logged as "the previous sweep is still running" -- the wrong story -- and would push the
        // next attempt out by a full interval. Ten minutes, the same wait the repair tick does for a sweep.
        if (runtime.repairing) {
          app.log.info('updater: a library repair is running, trying again in 10 minutes');
          retryIn = 10 * 60 * 1000;
        } else {
          // The running flag, the stored result and the summary line all live in runSweep now, so the panel's
          // "Run now" button gets the same treatment as this tick -- and this tick can see the button's sweep.
          const run = smart ? runSweep({ maxNew: 5, smart }, app.log) : runSweep({ maxNew: 5 }, app.log);
          if (run) await run;
          else if (runtime.finishing) {
            // v0.79.0: the finishing sweep of the behind series holds the flag. Asked to give way at its next chapter
            // (lib/finishDownloads.ts wantQuiet), it does, and the full sweep starts a minute on.
            wantQuiet();
            app.log.info('updater: the finishing downloads are giving way, trying again in a minute');
            retryIn = 60 * 1000;
          } else {
            // Another sweep holds the flag (Run now, or a check). Ten minutes on, as beside a repair, not a whole
            // interval: the full sweep must not lose six hours to it.
            app.log.info('updater: another sweep is running, trying again in 10 minutes');
            retryIn = 10 * 60 * 1000;
          }
        }
      } catch (e) {
        app.log.error(e as any);
      }
      setTimeout(tick, retryIn || hours * 60 * 60 * 1000).unref();
    };
    // The first run used to wait a full interval after boot, so every deploy pushed the next sweep out by
    // six hours: three deploys in one day meant no scheduled sweep at all, measured. Now the first run is
    // scheduled for whatever remains of the interval since the last COMPLETED sweep (persisted, so it
    // survives the restart), with a ten-minute floor so a restart loop cannot turn into a flood and a booting
    // server answers readers before it starts fetching.
    void (async () => {
      let hours = 6;
      let last = 0;
      try {
        const s = await pool.query('SELECT updater_hours, updater_last_run FROM server_settings WHERE id = 1');
        hours = Math.min(168, Math.max(1, s.rows[0]?.updater_hours || 6));
        last = s.rows[0]?.updater_last_run ? new Date(s.rows[0].updater_last_run).getTime() : 0;
      } catch { /* settings row not readable yet — keep the defaults */ }
      const due = last + hours * 60 * 60 * 1000 - Date.now();
      // Desktop: a two-minute floor instead of ten (lib/desktop.ts DESKTOP_FLOORS). A PC is switched off
      // every night, so a server's boot wait would push most of its sweeps past the time it is on at all.
      const delay = Math.max(firstRunFloor(10 * 60 * 1000, 'sweep'), due);
      app.log.info(`updater: first sweep in ${Math.round(delay / 60000)} min` + (last ? ` (last completed ${new Date(last).toISOString()})` : ' (no completed sweep on record)'));
      setTimeout(tick, delay).unref();
    })();
    // "Finish downloads on their own" (lib/finishDownloads.ts, Admin -> Settings, ON by default): the series that are
    // behind -- their source lists chapters they do not have yet -- are gone back to every FINISH_MINUTES by a sweep of
    // those series alone, and right after the earliest cooldown of their sources ends, so a series a site rate-limited
    // half-way through an add carries on by itself the minute the site said, instead of five chapters every six hours.
    // It never runs beside the full sweep or a repair (runSweep refuses, and it simply tries again next time), and with
    // nothing behind it starts nothing. The switch is read every tick, so turning it off stops it from the next one.
    const finishTick = async () => {
      let next = FINISH_MINUTES * 60_000;
      try {
        if (await finishDownloadsOn()) {
          if ((await behindCount()) > 0 && !runtime.updating && !runtime.repairing) {
            const run = runSweep({ maxNew: FINISH_PER_SERIES, sweepMax: FINISH_SWEEP_MAX, finishing: true }, app.log);
            if (run) await run;
          }
          // A site's cooldown ending before the next quarter-hour brings the next pass forward to it (half a minute
          // after, so the source is out of it), never closer than two minutes: a cooldown that keeps being renewed
          // must not turn this into a loop. Read even with nothing behind now (v0.79.0): a series waiting only on a
          // cooling source is not behind until that source can answer (`finish_after`), and this is its way back.
          const cool = await finishCooldownEnd();
          if (cool) next = Math.max(2 * 60_000, Math.min(next, cool.getTime() - Date.now() + 30_000));
        }
      } catch (e) {
        app.log.error(e as any);
      }
      setTimeout(finishTick, next).unref();
    };
    setTimeout(finishTick, firstRunFloor(5 * 60 * 1000, 'finishDownloads')).unref();
    // v0.80.0, the scout (lib/sourceScout.ts): every few minutes, one series whose own sources cannot get it its chapters
    // -- every one cooling, refusing or broken for what it lacks -- is looked for on the other installed sources, and a
    // source that is this series and has them is followed. The switch "Use other sources on their own", the hour's
    // search budget and the series' own backoff decide whether a look searches anything at all.
    const scoutLoop = async () => {
      try {
        await scoutTick();
      } catch (e) {
        app.log.error(e as any);
      }
      setTimeout(scoutLoop, SCOUT_TICK_MS).unref();
    };
    setTimeout(scoutLoop, firstRunFloor(10 * 60 * 1000, 'scout')).unref();
    // v0.82.0, the backup extensions (lib/backupExtensions.ts): every half hour, the extensions Uchiyomi installed by
    // itself to finish downloads are checked against what the series need, and one nothing has needed for three days
    // is removed -- remembered, and put back by the scout when a series it carried is stuck again. v0.83.0: then, for the
    // series no installed source has, one extension from the repository may be tried (at most one an hour, six a day).
    const backupLoop = async () => {
      try {
        await backupUpkeep();
        await storeLook();
      } catch (e) {
        app.log.error(e as any);
      }
      setTimeout(backupLoop, BACKUP_UPKEEP_MS).unref();
    };
    setTimeout(backupLoop, firstRunFloor(15 * 60 * 1000, 'backups')).unref();
    // v0.61.0, the release radar (lib/releaseRadar.ts): once, a minute after boot, every series with a source and no
    // radar yet is dated from what is already stored -- its listing and its chapters' arrivals, no source asked -- so
    // an upgrade's Releasing soon and Expected this week are not empty until each series' next check.
    setTimeout(() => {
      void refreshMissingRadars()
        .then((n) => { if (n) app.log.info(`radar: ${n} series dated from what is already here`); })
        .catch((e) => app.log.warn(`radar: the boot pass failed: ${(e as Error)?.message || e}`));
    }, 60 * 1000).unref();
  }

  /**
   * The Cloudflare solver, watched rather than waited on.
   *
   * ⚠️ `solverHealth` is good and it was invisible. It ran ONLY when an admin opened the Health tab, so a
   * solver that died at two in the morning stayed dead until somebody happened to look — while every
   * Cloudflare-protected source failed and recorded the failure against itself, which is the exact confusion
   * that check was written to clear up.
   *
   * Hourly: it is one HTTP call to a container on the same network, and the thing it watches is a Chrome
   * process known to leak memory and crash mid-challenge.
   *
   * EDGE-TRIGGERED. A solver that is down stays down, and a notification every hour about it is not
   * information — the same reasoning as the extension monitor's refresh-failure push. Only a CHANGE is
   * announced, in both directions, so recovery is told too.
   * Reintroduce by pushing whenever the status is bad rather than when it changes: a solver that dies on
   * Friday sends 48 notifications by Sunday and the operator turns them off.
   */
  {
    const HOUR = 60 * 60 * 1000;
    let lastBad: boolean | null = null;
    const tick = async () => {
      try {
        const h = await solverHealth();
        const bad = h.status === 'problem' || h.status === 'warn';
        if (lastBad !== null && bad !== lastBad) {
          await notifyAdmins(
            bad ? 'Cloudflare solver needs attention' : 'Cloudflare solver recovered',
            h.summary,
            '/admin/',
            'solver',
          );
        }
        if (bad !== lastBad) app.log.info(`solver health: ${h.status} — ${h.summary}`);
        lastBad = bad;
      } catch (e) {
        // A failed check must not end the schedule; that would be the very outage it is here to notice.
        app.log.error(e as any);
      }
      setTimeout(tick, HOUR).unref();
    };
    setTimeout(tick, firstRunFloor(10 * 60 * 1000, 'solverHealth')).unref();
  }

  /**
   * The header's view of the Health page (#101, lib/healthSummary.ts): the checks run here every six hours so
   * an admin's header can say "something needs attention" without the page ever having been opened -- which
   * is the whole point, since the page only speaks to somebody who already went to look. Every six hours is
   * well inside how long any of its findings takes to matter, and the Health page refreshes it too.
   */
  {
    const SIX_HOURS = 6 * 60 * 60 * 1000;
    const tick = async () => {
      try {
        const s = await refreshHealthSummary();
        if (s.count) app.log.info(`health: ${s.count} check(s) found something -- ${s.headline}`);
      } catch (e) {
        app.log.warn(`health summary: ${(e as Error)?.message || e}`);
      }
      setTimeout(tick, SIX_HOURS).unref();
    };
    setTimeout(tick, firstRunFloor(20 * 60 * 1000, 'healthSummary')).unref();
  }

  /**
   * The online matches stored by title before v0.55.7 checked them (#168, lib/matchCheck.ts): a couple of minutes after
   * boot -- on the upgrade, the one look at every AniList link, cover and banner stored before -- then every six hours
   * for whatever is still unchecked. Health's Duplicate series reads only checked links (lib/health.ts), so nothing is
   * grouped -- or merged by Fix everything -- on a link this has not looked at yet.
   */
  scheduleMatchCheck(app.log);

  /**
   * Discover's name lookups (v0.56.0, lib/discoverIdentity.ts): the known names load, and the asking -- AniList, MangaDex,
   * MangaUpdates, once per name, paced -- runs whenever Discover shows a name nobody has asked about yet.
   */
  startTitleWorks(app.log);

  /**
   * The chapters merges before v0.57.0 left twice (lib/mergeLeftovers.ts): a few minutes after boot, each kept once --
   * the extra copy's file deleted from the download folder, or set aside where the server may not delete -- by the
   * merge's own rules, once. It stamps itself done; every later boot only reads the stamp.
   */
  scheduleMergeLeftovers(app.log);

  /**
   * The outside rating (v0.58.0, lib/anilistScores.ts): AniList's score and popularity for every series linked to its
   * entry, a few minutes after boot and then every six hours -- each round only what is missing or three days old.
   */
  scheduleAniListScores(app.log);

  // Opt-in discovery continues across the whole library and after restart, without needing page views.
  const stopTitleLogoScan = startTitleLogoScan(app.log);
  app.addHook('onClose', async () => { stopTitleLogoScan(); });
  const stopTitleExtractions=startTitleExtractions(app.log);
  app.addHook('onClose',async()=>{stopTitleExtractions();});
  const stopTitleExtractionBatch=startTitleExtractionBatch(app.log);
  app.addHook('onClose',async()=>{stopTitleExtractionBatch();});

  /**
   * The opt-in install count.
   *
   * ⚠️ THE FIRST THING THIS DOES IS CHECK CONSENT, EVERY TICK, FROM THE DATABASE. Not a value captured at
   * boot: an admin who turns it off must stop being counted without restarting the server, and reading the
   * flag at the top of each run is what makes the switch mean that. With it off, nothing here touches the
   * network at all -- there is no request to fail closed.
   *
   * Daily, and the first run waits an hour: nothing about this is urgent, and an install that is restarted
   * repeatedly (a crash loop, someone tuning their compose file) must not turn a headcount into a flood.
   * Sending at most one ping a day per install is also what makes the number mean "installs", not "boots".
   *
   * Not on desktop at all (owner decision): the switch is hidden there and nothing is ever sent, whatever a
   * restored server database says about consent.
   */
  if (!isDesktop()) {
    const DAY = 24 * 60 * 60 * 1000;
    const tick = async () => {
      try {
        const row = await one<{ on: boolean; secret: string | null; last: Date | null }>(
          'SELECT install_ping AS on, install_ping_secret AS secret, install_ping_last AS last FROM server_settings WHERE id = 1',
        ).catch(() => null);
        // No consent, or no secret because consent was never given: send nothing, say nothing.
        if (row?.on && row.secret) {
          const since = row.last ? Date.now() - new Date(row.last).getTime() : Infinity;
          if (since >= DAY - 60_000) {
            const ok = await sendPing(buildPayload(row.secret, installFacts(appVersion())));
            // Only a delivered ping moves the clock, so a collector that is down is retried tomorrow
            // rather than silently counted as done.
            if (ok) await q('UPDATE server_settings SET install_ping_last = now() WHERE id = 1');
          }
        }
      } catch (e) {
        app.log.error(e as any);
      }
      setTimeout(tick, DAY).unref();
    };
    setTimeout(tick, 60 * 60 * 1000).unref();
  }

  /**
   * Daily source watchdog.
   *
   * A source that dies quietly stays dead: it answers with an empty list, throws nothing, records nothing,
   * and keeps reporting healthy. One install ran six weeks that way after its main site's domain was
   * repurposed into an unrelated website, and only noticed because the dots on Discover looked wrong.
   *
   * Daily rather than hourly because each sweep genuinely scrapes every source, and they share one
   * Cloudflare solver. The first run waits ten minutes so a restart loop cannot turn this into a flood, and
   * so a server that has just booted is answering readers before it starts checking itself.
   */
  {
    const DAY = 24 * 60 * 60 * 1000;
    const tick = async () => {
      try {
        const r = await runSourceCheck();
        app.log.info(`source check: ${r.sources.length} checked, ${r.needsAttention.length} need attention`);
      } catch (e) {
        app.log.error(e as any);
      }
      setTimeout(tick, DAY).unref();
    };
    // Desktop: from the last check's stamp, not from boot. The server is up for weeks, so "ten minutes after
    // boot, then daily" is daily; a PC that is on for a few hours a day would otherwise check every source on
    // every start (and never reach the second tick). ⚠️ The stamp is per source (sourceWatchdog.ts writes
    // source_health.checked_at), so the newest one is the last run; none at all means run at the floor.
    if (isDesktop()) {
      void (async () => {
        const row = await one<{ last: Date | null }>('SELECT max(checked_at) AS last FROM source_health').catch(() => null);
        const last = row?.last ? new Date(row.last).getTime() : 0;
        setTimeout(tick, stampDelay({ last, interval: DAY, floor: DESKTOP_FLOORS.watchdog, now: Date.now() })).unref();
      })();
    } else setTimeout(tick, 10 * 60 * 1000).unref();
  }

  /**
   * The nightly library repair (lib/repair.ts).
   *
   * Five steps, in order: clear stale Cloudflare state, count the pages of chapter files nobody has opened,
   * give week-old capped failures another chance, replace one- and two-page chapters where another source
   * has a longer copy, and look for a source that can fill a gap. It never deletes, merges or renumbers
   * anything -- the two findings that need a decision stay one-click actions an admin confirms.
   *
   * ⚠️ THE SWITCH IS RE-READ FROM THE DATABASE EVERY TICK, never captured at boot, the same rule as the
   * install count and the read-chapter cleanup: an admin who turns it off must stop it without restarting
   * the server. With it off this does one SELECT and re-arms.
   *
   * ⚠️ Never beside a chapter sweep, in either direction: the sweep tick above waits ten minutes for a
   * repair, this one waits ten minutes for a sweep, and both jobs refuse to start on top of the other.
   *
   * Its own interval (REPAIR_HOURS, default 24) counted from the END of the last completed FULL run, which is
   * persisted -- so a deploy does not push the next repair out by a whole day, the way the sweep's first
   * run used to be pushed out by six hours. (Only a full run writes repair_last_run since v0.49.0: a one-row
   * Health fix pressed at 23:00 used to push the next nightly after a restart to 23:00 the day after.) The floor is thirty minutes rather than the sweep's ten: this
   * job opens two thousand archives, and a server that has just booted should be answering readers first.
   * Owned mode only: everything it repairs lives in lib_books and DL_ROOT, which a Komga-backed install
   * does not have. `OWNED`, for the reason given at the sweep above.
   */
  if (OWNED) {
    const tick = async () => {
      let next = REPAIR_HOURS * 60 * 60 * 1000;
      try {
        const s = await pool.query('SELECT repair_enabled, nightly_mode FROM server_settings WHERE id = 1');
        if (s.rows[0]?.repair_enabled === false) {
          app.log.info('repair: switched off in settings, nothing to do');
        } else if (runtime.updating && runtime.finishing) {
          // v0.79.0: the finishing sweep of the behind series (lib/finishDownloads.ts) gives way when asked; a minute on,
          // the nightly has its place instead of waiting out passes that come every quarter of an hour.
          wantQuiet();
          app.log.info('repair: the finishing downloads are giving way, trying again in a minute');
          next = 60 * 1000;
        } else if (runtime.updating) {
          app.log.info('repair: a chapter sweep is running, trying again in 10 minutes');
          next = 10 * 60 * 1000;
        } else if (s.rows[0]?.nightly_mode === 'autofix') {
          // v0.55.0: Admin → Settings chose Fix everything for the nightly (lib/autofix.ts), as if an admin had pressed it
          // on Health, with nobody's name on it -- the background view that sees everything, as the scanner's. Read every
          // tick, so the choice applies to the next night without a restart. Beside a repair, a Find or another Fix
          // everything it waits ten minutes, as for a sweep.
          const r = startAutofix(null, { origin: 'nightly', log: app.log });
          if ('busy' in r) {
            app.log.info(`repair: Fix everything could not start beside a running ${r.busy}, trying again in ${r.busy === 'sweep' && runtime.finishing ? 'a minute' : '10 minutes'}`);
            next = r.busy === 'sweep' && runtime.finishing ? 60 * 1000 : 10 * 60 * 1000;
          } else {
            await autofixSettled();
            // v0.60.1: then the repair steps Fix everything does not drive itself (lib/autofix.ts AFTER_NIGHTLY_AUTOFIX),
            // as the plain nightly would have run them. A partial run: its own Tasks card, and repair_last_run left alone.
            const rest = runRepair(app.log, { only: [...AFTER_NIGHTLY_AUTOFIX] });
            if (rest) await rest;
          }
        } else if (runtime.autofixing) {
          app.log.info('repair: Fix everything is running, trying again in 10 minutes');
          next = 10 * 60 * 1000;
        } else {
          // No opts at all: an automatic run honours the switch (checked again inside the job) and audits
          // with a null user, which is what tells the Activity feed nobody pressed anything.
          const run = runRepair(app.log);
          if (run) await run;
          else app.log.info('repair: the previous run is still going, skipping this tick');
        }
      } catch (e) {
        // Outside the re-arm below, so a run that threw does not end the schedule.
        app.log.error(e as any);
      }
      // Told to the Health page and the Tasks row ("next run in 21 h") every time the timer is armed.
      setRepairNext(Date.now() + next);
      setTimeout(tick, next).unref();
    };
    void (async () => {
      let last = 0;
      try {
        // The nightly's last end, whichever it ran: the full repair writes repair_last_run, and a nightly Fix everything
        // (v0.55.0) is a repair_runs row of its own -- without it a deploy after a nightly Fix everything ran the next
        // one thirty minutes after boot.
        const s = await pool.query(
          `SELECT GREATEST(st.repair_last_run,
                           (SELECT max(r.finished_at) FROM repair_runs r WHERE r.kind = 'autofix' AND r.origin = 'nightly' AND r.status <> 'interrupted')) AS last
             FROM server_settings st WHERE st.id = 1`);
        last = s.rows[0]?.last ? new Date(s.rows[0].last).getTime() : 0;
      } catch { /* settings row not readable yet -- run on the floor */ }
      const delay = Math.max(firstRunFloor(30 * 60 * 1000, 'repair'), last + REPAIR_HOURS * 60 * 60 * 1000 - Date.now());
      app.log.info(`repair: first run in ${Math.round(delay / 60000)} min`
        + (last ? ` (last completed ${new Date(last).toISOString()})` : ' (no completed run on record)'));
      setRepairNext(Date.now() + delay);
      setTimeout(tick, delay).unref();
    })();
  }

  /**
   * The slow archive (#117, lib/archive.ts): series queued to be fetched a chapter at a time, paced per source.
   * It schedules itself -- a first look ten minutes after boot (three on desktop), then whenever a break ends --
   * and stands aside for every sweep, repair and source check. `jobBusy` is how it sees a download a person
   * started on the same series. Owned mode only, like the sweep: it writes DL_ROOT and lib_books.
   */
  if (OWNED) startArchive({ busy: jobBusy, log: app.log });

  /**
   * Automatic hero banners (v0.51.0, lib/autoHero.ts): made from the series' own pages for every series without a
   * banner of its own, a series at a time and paced, standing aside for a sweep, a repair or the source check. First
   * run twenty minutes after boot, then daily; a series someone opens makes its own on demand meanwhile. Owned mode
   * only: it reads lib_books.
   */
  if (OWNED) startHeroWarmup(app.log);

  // Drop import batches nobody will come back to (`sweepImportBatches` in routes/admin.ts owns the rule:
  // finished ones after a week, unfinished ones after a month). Daily, first run fifteen minutes after
  // boot so a restart loop cannot turn it into a churn. A batch left `resolving`/`review`/`importing` used
  // to be exempt for ever, which meant a forgotten batch and its up-to-500 candidate rows never went away.
  {
    const DAY = 24 * 60 * 60 * 1000;
    const tick = async () => {
      try {
        const r = await sweepImportBatches();
        if (r.removed) app.log.info(`import batches: swept ${r.removed}`);
      } catch (e) {
        app.log.error(e as any);
      }
      setTimeout(tick, DAY).unref();
    };
    setTimeout(tick, firstRunFloor(15 * 60 * 1000, 'importSweep')).unref();
  }

  // Keep the installed extensions current with the repositories they came from.
  //
  // Its own schedule rather than a step in the watchdog above: that one is a daily, deliberately serial
  // scrape of every source at up to 45 seconds each, and this is one index download plus one list query.
  // Sharing a schedule would mean either running the expensive thing four times a day or catching an
  // upstream push a day late -- and upstream pushes roughly every fifteen hours.
  if (suwayomiConfigured()) {
    const tick = async () => {
      let hours = 6;
      try {
        const s = await pool.query('SELECT extension_hours FROM server_settings WHERE id = 1');
        hours = Math.min(168, Math.max(1, s.rows[0]?.extension_hours || 6));
        const run = runExtensionMonitor(app.log);
        if (run) await run;
        else app.log.info('extensions: the previous check is still running, skipping this tick');
      } catch (e) {
        app.log.error(e as any);
      }
      setTimeout(tick, hours * 60 * 60 * 1000).unref();
    };
    // Same reasoning as the sweep: schedule the REMAINDER of the interval since the last completed check, so
    // a deploy does not push the next one out by a full interval. The ten-minute floor also means a fresh
    // install sees its first check while someone is still watching, rather than six hours later.
    void (async () => {
      let hours = 6;
      let last = 0;
      try {
        const s = await pool.query('SELECT extension_hours, extension_last_run FROM server_settings WHERE id = 1');
        hours = Math.min(168, Math.max(1, s.rows[0]?.extension_hours || 6));
        last = s.rows[0]?.extension_last_run ? new Date(s.rows[0].extension_last_run).getTime() : 0;
      } catch { /* settings row not readable yet -- keep the defaults */ }
      const delay = Math.max(firstRunFloor(10 * 60 * 1000, 'extensionCheck'), last + hours * 60 * 60 * 1000 - Date.now());
      app.log.info(`extensions: first check in ${Math.round(delay / 60000)} min`);
      setTimeout(tick, delay).unref();
    })();

    // The engine keeps a copy of every page it serves and never deletes one; left alone it filled a host's
    // system disk (17 GB, 2026-09-27). Emptied after each extension download job and every half hour while
    // nothing is downloading through it, never mid-chapter (lib/sources/suwayomi/cache.ts).
    startEngineCacheKeeper(app.log);
  }

  // Nightly backup, aligned to a wall-clock hour and re-read from settings each time the timer is armed.
  //
  // ⚠️ `arm()` IS THE ONLY SCHEDULER, and it always clears the pending timer before setting the next one.
  // The hour used to be re-read only when a run finished, so a change made at 10:00 from 3 to 22 still fired
  // at 03:00 tomorrow and only the run after that landed at 22:00 -- the Tasks tab said "daily at 22:00" for
  // a night that ran at three. The settings route now calls `runtime.rearmBackup` after writing the hour,
  // and because a re-arm clears first, one arriving DURING a running backup replaces the timer that run's
  // `finally` is about to set rather than adding a second one: the arm CALLED last wins (a generation counter
  // inside `arm` makes an earlier arm that resolves later stand down), and there is only ever one timer.
  // Reintroduce by having `backupTick` call `setTimeout` itself again.
  {
    let timer: NodeJS.Timeout | null = null;
    // Bumped by every arm(); an arm that is no longer the newest when its SELECT resolves stands down.
    let gen = 0;
    const backupTick = async () => {
      // v0.61.1 (#199): switched off in Admin → Settings, read as the timer fires so the switch needs no restart. The
      // night passes and the timer is set for the next one; Run now under Tasks still backs up (routes/admin.ts).
      // Reintroduce by deleting this line: backupHour.test.ts "a nightly switched off does not run" finds no check.
      if (!(await backupSettings()).enabled) { void arm(); return; }
      try {
        runtime.backingUp = true;
        // Before the run, success or not: the desktop catch-up reads it (backupDelay in lib/backup.ts).
        runtime.lastBackupAttempt = Date.now();
        const r = await runBackup();
        runtime.lastBackup = Date.now();
        runtime.lastBackupResult = { bytes: r.bytes, ms: r.ms, configEmpty: r.configEmpty, sizeUnknown: r.sizeUnknown };
        app.log.info(`backup: ${(r.bytes / 1024 / 1024).toFixed(1)} MB in ${r.ms}ms -> ${r.dir}`);
      } catch (e) {
        app.log.error(e as any);
      } finally {
        runtime.backingUp = false;
        void arm();
      }
    };
    // The server: the next `backup_hour`, exactly as before. The desktop: the same, unless the last run is
    // more than a day old -- a PC that is off at that hour every night would otherwise never back up -- in
    // which case it runs a few minutes after start (backupDelay in lib/backup.ts).
    const nextBackupDelay = async (): Promise<number> => {
      let hour = 3;
      let lastRun: number | null = null;
      // A nightly switched off has no night to catch up on: without this the desktop's catch-up would wake every five
      // minutes to find it off (v0.61.1).
      let on = true;
      try {
        const s = await pool.query('SELECT backup_hour, backup_last_run, backup_enabled FROM server_settings WHERE id = 1');
        const h = Number(s.rows[0]?.backup_hour);
        if (Number.isInteger(h) && h >= 0 && h <= 23) hour = h;
        lastRun = s.rows[0]?.backup_last_run ? new Date(s.rows[0].backup_last_run).getTime() : null;
        on = s.rows[0]?.backup_enabled !== false;
      } catch { /* settings not readable yet — keep 03:00 */ }
      return backupDelay({ hour, lastRun, lastAttempt: runtime.lastBackupAttempt, now: Date.now(), desktop: isDesktop() && on });
    };
    const arm = async () => {
      // The clear sits AFTER the await, right before the set, with nothing between them. Clearing before the
      // await lets two overlapping arms (a re-arm during a run's `finally`) both pass the clear and both set
      // a timer, the first of which is then orphaned but live: two backups a night.
      //
      // ⚠️ And the LAST-CALLED arm must own the timer, not the last-resolved one. Two PATCHes of the hour
      // milliseconds apart (5 then 18) issue two SELECTs on separate pool connections; when the first one
      // resolves after the second, clear-then-set alone leaves the surviving timer at the superseded hour,
      // and the night's one backup runs at 05:00 while the Tasks tab says 18:00. So each arm takes a
      // generation number before its await and stands down if a newer arm has started meanwhile: only the
      // newest arm ever reaches the set. Reintroduce by dropping the `g !== gen` return.
      const g = ++gen;
      const delay = await nextBackupDelay();
      if (g !== gen) return;
      if (timer) clearTimeout(timer);
      timer = setTimeout(backupTick, delay);
      timer.unref();
    };
    runtime.rearmBackup = () => { void arm(); };
    void arm();
  }

  /**
   * Desktop: notice the PC waking up, and re-aim the backup.
   *
   * ⚠️ Timers count monotonic time, which does not advance while a Mac sleeps (and may not on Windows), but
   * the backup is aimed at a wall-clock hour. A laptop that sleeps from 23:00 to 07:00 fires its 03:00
   * backup around 11:00 -- or, closed again before then, not that day at all. So once a minute compare the
   * wall clock with the last tick: a jump of more than five minutes means the machine slept, and re-arming
   * re-reads the hour and the last run, which catches up at once if the night was missed (backupDelay).
   * The other jobs run on intervals and at worst run one interval late; that is documented, not fixed.
   * Reintroduce by deleting this block: desktopSwitchHygiene.test.ts "the backup catch-up is wired, and a
   * desktop wake re-arms the backup".
   */
  if (isDesktop()) {
    const EVERY = 60 * 1000;
    const SLEPT = 5 * 60 * 1000;
    let wall = Date.now();
    setInterval(() => {
      const now = Date.now();
      if (now - wall > EVERY + SLEPT) {
        app.log.info(`woke after about ${Math.round((now - wall) / 60000)} min asleep; re-aiming the backup`);
        runtime.rearmBackup?.();
      }
      wall = now;
    }, EVERY).unref();
  }

  /**
   * The opt-in read-chapter cleanup (lib/chapterCleanup.ts).
   *
   * ⚠️ CONSENT IS RE-READ FROM THE DATABASE ON EVERY TICK, inside runChapterCleanup, never captured at boot.
   * Same rule as the install count and for a much sharper reason: an admin who switches this off must stop
   * losing files without restarting the server. With it off the tick does one SELECT and returns.
   *
   * Hourly, not daily, because zero days is a supported setting and it has to mean something. An admin who
   * sets "delete as soon as it is read" and then waits until tomorrow morning has been told one thing and
   * given another. Hourly is the compromise: the work is one indexed query when there is nothing to do.
   *
   * The first run waits fifteen minutes. This is the one job whose first run after a restart can delete
   * files, so a crash loop must not turn into a delete loop, and a server that has just booted should be
   * answering readers before it starts removing things from disk.
   *
   * Not scheduled against a Komga library: DL_ROOT is written only by the owned downloader, and read state
   * there lives in Komga rather than in read_progress, so the rule this job applies would be reading the
   * wrong table about the wrong files.
   */
  if (process.env.LIBRARY_BACKEND !== 'komga') {
    const HOUR = 60 * 60 * 1000;
    const tick = async () => {
      try {
        const run = runChapterCleanup(app.log);
        if (run) await run;
        else app.log.info('cleanup: the previous run is still going, skipping this tick');
      } catch (e) {
        // Outside the re-arm below, so a run that threw does not end the schedule.
        app.log.error(e as any);
      }
      setTimeout(tick, HOUR).unref();
    };
    setTimeout(tick, firstRunFloor(15 * 60 * 1000, 'cleanup')).unref();
  }

  // Abandoned half-writes from a previous life: a chapter or cache file whose rename never happened. A
  // refetch the previous life died in has its old copy put back by the same walk, and the row's tombstone
  // mark is cleared HERE, not "by the next scan": there is no boot scan, so a restored chapter otherwise
  // read as deleted -- refused by the reader, hidden from OPDS and the offline plan -- until an unrelated
  // scan happened to run, which on a quiet series is days.
  void reapStaleTemp(DL_ROOT).then(async ({ reaped, restored }) => {
    if (reaped) app.log.info(`reaped ${reaped} half-written file(s) under ${DL_ROOT}`);
    if (restored.length) {
      const n = await unpruneRestored(DL_ROOT, restored).catch(() => 0);
      app.log.info(`put back ${restored.length} chapter(s) left aside by an interrupted refetch; ${n} row(s) un-marked`);
    }
  }).finally(() => {
    // After the reaper, which puts files back at the names their rows have: a rename pass a restart cut short (#492).
    if (OWNED) startChapterZeros(app.log);
  });

  // Stop at a boundary, and say so. Before this there was no handler at all: `docker compose up -d` in the
  // middle of a sweep killed it mid-chapter, the job card polled a dead id, and nothing recorded that a run
  // had been interrupted rather than finished.
  for (const sig of ['SIGTERM', 'SIGINT'] as const) {
    process.once(sig, () => {
      runtime.stopping = true;
      app.log.info(`${sig}: finishing the current chapter, then stopping`);
      // The translation engine's processes (lib/translate/engine.ts), if running: nothing of theirs is worth waiting for.
      stopEngine();
      // The download log's last lines first: a chapter that finished a moment ago is written down, not lost. A Find
      // other sources run (v0.49.1) closes its own row meanwhile -- `interrupted`, with every series it never reached
      // listed as not tried, and its audit line -- given FIND_SHUTDOWN_MS at most; what it does not finish,
      // closeInterruptedFindRuns does at the next boot, the same way.
      void Promise.all([app.close(), findSettledWithin()]).then(flushActivityLog).finally(() => process.exit(0));
      setTimeout(() => process.exit(0), 20_000).unref(); // never hang a shutdown on a slow site
    });
  }

  // ⚠️ Desktop: this PC only. 0.0.0.0 would put the library on the LAN (and raise a firewall prompt on first run)
  // for an app that has no sign-in screen.
  await app.listen({ host: isDesktop() ? '127.0.0.1' : '0.0.0.0', port: env.PORT });

  // Says which topology is running, so "why is / a 404" is answerable from `docker compose logs`.
  console.log(webRootConfigured()
    ? `[web] serving the app from ${process.env.WEB_ROOT} (single container)`
    : '[web] API only; the web app is served separately');

  // Content fingerprints for the library, filled in behind the server rather than during boot: it reads
  // every archive on disk, so putting it on the boot path would make start-up time grow with the size of
  // someone's library. Not finishing is harmless -- a row without one is "not known" -- but late is not: Rescan
  // everything tells a moved or renamed file from a gone one, and LIBRARY_REMATCH a moved folder, only by a
  // fingerprint taken BEFORE the move. So besides a pass a minute after boot and every six hours, a scan that meets
  // files with no fingerprint arms one a few minutes on (lib/fingerprintJob.ts, v0.55.7).
  if (process.env.LIBRARY_BACKEND !== 'komga') scheduleFingerprintBackfill();

  // Page hashes, for skipping the pages that are not the story. Started later than the fingerprint job and
  // deliberately last: it decodes every page in the library, which is the heaviest thing this process ever
  // does. Nothing breaks while it is unfinished -- an un-hashed page is simply never skipped.
  if (process.env.LIBRARY_BACKEND !== 'komga') schedulePageHashBackfill();
}

main().catch((e) => {
  // eslint-disable-next-line no-console
  console.error('Fatal:', e);
  process.exit(1);
});

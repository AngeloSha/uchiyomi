# Uchiyomi API

Everything the web app does, it does over this API, so anything you can do in the browser you can script.

This page covers how to authenticate and the endpoints worth scripting. It is not an exhaustive dump of
every route; the full list is at the bottom for reference, and the complete, browsable reference is served
by the app itself at **`/api/docs`** (Swagger UI, with "try it out") from
[`bff/openapi.yaml`](../bff/openapi.yaml). Both this list and that file are checked against the registered
routes in both directions by `bff/test/openapiCoverage.test.ts`, so neither can silently fall behind.

## Authenticating

There are two ways in, and for scripts you want the second one.

**Session tokens** are what the web app uses: `POST /auth/login` returns a JWT that expires after 15 minutes,
refreshed with a rotating cookie. Fine for a browser, miserable for a cron job.

A session token is checked against its account on every request (since v0.78.1): a disabled or deleted account's
token stops working on its next request, and an admin whose role is taken away loses admin access at once. Signing out
ends the refresh cookie; an access token already handed out still works until it expires, within 15 minutes.

Password sign-in takes at most ten requests per address in five minutes, and five failed passwords for one username
from one address in fifteen minutes. Past either it answers **429** with `Retry-After`. A wrong password never locks the
account; wrong two-factor codes, and wrong current passwords behind a session, still do (five, for 15 minutes). Until a
password is accepted, an unknown username, a wrong password and a disabled or locked account all get the same **401**
`{ "error": "invalid_credentials" }`; the right password for a disabled account gets **403** `{ "error": "disabled" }`,
and for a locked one **423** `{ "error": "locked" }`.

**API tokens** are long-lived, revocable, and scoped. Create one under **Profile → Connections → API tokens → New token** (the form opens inline).
The token is shown once, so copy it then. It looks like `uy_` followed by random characters.

```bash
curl -H "Authorization: Bearer uy_your_token_here" https://your-server/api/home
```

### Scopes

| Scope | What it allows |
| --- | --- |
| `read` | `GET` requests, plus `POST /api/series/search` — a query whose input happens to be a body. Every token has this. |
| `write` | Anything that changes data: progress, favorites, adding series. |
| `admin` | The `/api/admin/*` endpoints. |

Scopes only ever *restrict*. An `admin`-scoped token belonging to a non-admin account still cannot reach the
admin API, and a token without `write` gets `403` on any non-`GET` request other than the library search:

```json
{ "error": "forbidden", "message": "This token is read-only." }
```

The same holds outside `/api/admin/*` (since v0.78.1): wherever an admin may do more than a member -- stop someone
else's download or archive, or see a series' admin details -- a token needs the `admin` scope too. Without it, an
admin's `read`/`write` token acts as an ordinary account there.

Give a token the least it needs. A backup script that only reads your library should be `read`, so that a
token accidentally committed to a repo cannot delete anything.

Tokens can be given an expiry, and revoking one takes effect on the next request. Both are managed in the
same panel as your active sessions.

### Images and OPDS

`/img/*` is authorised by the `yomi_img` cookie rather than a header, because `<img>` tags can't send one — it
also accepts an OPDS token over HTTP Basic, so an OPDS reader can load covers and pages with the same
credentials it uses for the feed, **and, since v0.29.0, an API token as a Bearer**, so a third-party client
such as the Mihon extension needs one credential for the JSON and the pictures alike. A `read`-scoped token
is enough for images. `/opds/*` uses HTTP Basic with your OPDS token as the password
(**Profile → Connections → External readers**) and does not accept API tokens. A disabled account's OPDS token is refused (**401**) on the feed
and on `/img/*` alike, like every other credential of a disabled account, and works again once the account
is re-enabled — the token itself is not revoked.

### The Komga-compatible surface

`/api/v1/*` and `/api/v2/*` (since v0.38.0) speak Komga's API for Mihon's Komga extension and its Komga
tracker, and take an API token three ways: `X-API-Key: uy_…` on every request (the extension's API key
field), `Authorization: Bearer uy_…` (the way the rest of the API takes it), or `Authorization: Basic` with
the token as the **password** and any username (what the extension sends after a 401 when no key is set) —
in that order of precedence, and any presented credential outranks a remembered cookie. No credential is
**401** with `WWW-Authenticate: Basic` — the extension's Basic authenticator fires on a 401 and on nothing
else. Account passwords are refused there on purpose, right or wrong: the protocol has no channel for a
two-factor code, and a password path would have walked around 2FA and the lockout. OPDS tokens and session
JWTs are refused too. Ten failed credentials from one address in five minutes (the budget `/auth/login`
has) and every further request from that address that presents a credential is **429** `too_many_requests`
with `Retry-After` until the window ends; a request with no credential and a cookie-only request are
neither counted nor blocked, and a valid key never counts. A credentialed request also sets an
`UCHIYOMI-SESSION` cookie, honoured **only by those routes**, for the tracker's requests, which carry no
credential at all; the cookie names the token row, which is re-read on every use, so revoking the token,
letting it expire or disabling the account ends the cookie on the next request, and signing out of the
web app (`POST /auth/logout`) clears it from a browser alongside the other cookies. Details under
[Komga-compatible API](#komga-compatible-api-mihons-komga-extension-and-tracker) in the route list.

## Conventions

- Base URL is your server's origin. All paths below are absolute.
- Request and response bodies are JSON; send `Content-Type: application/json` when posting.
- List endpoints return `{ "content": [...] }`.
- Errors return a non-2xx status with `{ "error": "<code>", "message": "<human sentence>" }`.
- IDs are strings. Series and book IDs are stable; don't parse them.

## Common tasks

**What am I in the middle of?**

```bash
curl -H "Authorization: Bearer $TOK" https://your-server/api/home
```

Returns the shelves the home screen is built from, including the on-deck books with their progress.

**Mark a chapter as read**

```bash
curl -X PUT -H "Authorization: Bearer $TOK" -H 'Content-Type: application/json' \
  -d '{"page": 20, "completed": true, "silent": true}' \
  https://your-server/api/books/BOOK_ID/progress
```

`silent: true` means "this is an explicit action, not organic reading": it writes exactly what you say
(including marking something *unread*) and stays out of your reading history and streaks. Leave it off and
the write can only ever move a chapter forward to completed, never back.

If you have a tracker connected, finishing a chapter this way syncs it like any other.

**Add a series**

Two steps: find it, then add the result. Adding takes a source and that source's own id for the series, not a
URL.

```bash
# 1. find it — searches your enabled sources in order (six at a time since v0.59.0) and returns {source, sourceId, title, ...}
curl -H "Authorization: Bearer $TOK" "https://your-server/api/sources/find?q=solo+leveling"

# 2. add it
curl -X POST -H "Authorization: Bearer $TOK" -H 'Content-Type: application/json' \
  -d '{"source":"mangadex","sourceId":"32d76d19-8a05-4db0-9fc2-e0b0648fe9d0","chapterCount":10,"autoUpdate":true}' \
  https://your-server/api/sources/add
```

An add **never fetches a chapter the library already holds**. What is held is read from the library by
folder across every root, so a read-only library the server did not download counts, whatever the files
there are named — removing a series and adding it again downloads only what is genuinely missing, instead
of fetching the whole back catalogue and filing every chapter a second time. One deliberate exception: a
chapter removed with **Delete files** *is* fetched again. The nightly sweep treats that tombstone as held
so it does not undo a deliberate deletion; an add is somebody asking for the chapter now.

`chapterCount` limits how many chapters to grab (omit for all). It counts from the OLDEST unless
`chapterFrom: "newest"` is sent, and whichever end it counts from the selection is downloaded ascending, so
a partial add always reads as a coherent run. With `newest`, the chapters below the selection are left to
**Find missing chapters** rather than the updater: a chapter floor is set on the series so the scheduled
sweep fetches new releases only, instead of backfilling the whole back catalogue five per night with each
new chapter queued behind it. `autoUpdate` enrols it in the scheduled updater.

`chapterFrom: "none"` (since v0.34.0) adds the series with **no chapters at all** — the dialog's "Nothing
yet — pick chapters later". The row is created and followed, the listing is written so the series page can
show what the source has, nothing is downloaded, and the chapter floor is set just above the newest listed
number (`max + 0.001`: every number the source lists today is below it, the next release is not; no floor
when the source lists nothing), so auto-update takes only chapters released after the add. Older ones can
be fetched from the series page. The row is stamped as checked — the add just asked the source — so the
series' `checkedAt` and the source's chapter count are set from the start rather than after the first
sweep, and a series removed from the library and added back this way is revived under its old id (its
favourites, notes and read marks with it). `chapterCount` is ignored, and an empty listing is not
`no_chapters` — an announced title with nothing out yet is what this is for. The answer is `{ok, title,
folder, chapters: 0, started: false, nothing: true}`; `nothing` is what tells it from "already in library",
which also answers `chapters: 0`.

`GET /api/sources` lists what you can reach: each entry carries `id`, `name`, `lang` (null when the source
declares no single language, which means it belongs to every language group), `latest` (whether it can be
browsed without a query), `popular` (whether it can offer its own popularity ranking), `searchPages` (since v0.96.0,
whether a search on it goes on past the first page: every extension's does), `used` (how many
series in the library came from it), its health `status`, and `note`. `GET /api/sources/search?source=&q=&page=`
searches one source; since v0.96.0 ([#331](https://github.com/AngeloSha/uchiyomi/issues/331)) `page` (1-based, at most
30) asks a later page of the same search, as the site pages it, and a source without `searchPages` answers a later
page with `{ content: [] }`, never its first page again. Since v0.82.0 a backup extension's source (one
Uchiyomi installed by itself to finish downloads, removed again when unused) carries `backup: true`: it is listed so a
chapter's source can be named, and left out of every route Discover uses -- `search-all`, `search`, `latest`,
`popular`, `find` and `edition-candidates` never ask it.

**Backup extensions** (since v0.82.0). Extensions Uchiyomi installed by itself are backups: a row of
`GET /api/admin/extensions/catalog` carries `backup: true`, an `extension` source of
`GET /api/admin/sources/overview` carries `backup: {lastNeededAt, removesAt}` (`removesAt` null while a series uses it
as its main source), and a source of `GET /api/series/:id` (and the admin follow routes' `sources`) carries
`backup: true`. `POST /api/admin/extensions/catalog/:pkgName` with `{action: "keep"}` makes one the admin's (`{ok,
kept}`); `install`, `enable`, a person's follow, attach or Make main do the same. An `uninstall` there marks the
package refused: Uchiyomi never installs it again. Installs, updates and removals run one at a time: `install`,
`update`, `uninstall` and `POST /api/admin/extensions/update-all` wait up to two minutes for another, then answer
**409** `busy` with `messageSaid` `extension.busy`.

**MangaDex in other languages** (since v0.52.0, #123). `mangadex` is MangaDex in English, always on. Every other
language an admin switches on (`mangadexLangs` on `PATCH /api/admin/settings`) is a source of its own, with the id
`mangadex-<code>` and the name "MangaDex (ES-419)" (`mangadex-es-419`, `mangadex-pt-br`, `mangadex-zh-hant`, …) and
`lang` set to the app code. Its search and Popular find only titles with chapters in that language, its Newest is
its newest chapters, and its chapter list is that language only, with no fallback; English search is unfiltered and
English's chapter list still falls back to other languages for a title with no English. Newest, in every language
including English, is the newest chapters in that language (`/chapter` ordered by `readableAt`) and the series they
belong to, so a title whose last English chapter is old no longer heads English Newest because of an upload in
another language. Every MangaDex source shares one rate limit: a 429 pauses all of them until the moment MangaDex
names, and a request that would wait more than ten seconds is refused without being sent (a listing counts it as
slow, never as a cooldown). Each carries `extension: {pkgName: "mangadex", name: "MangaDex"}`, so a client can
show them as one provider. A chapter's `lang` on a MangaDex copy is the app code (`es-419`, never MangaDex's
`es-la`).

`status` is `ok`, `disabled`, or, while a cooldown is running, one of `rate_limited` / `blocked` / `down`.
It is also `quiet`, which means the source answers without error and returns nothing: a listing that has
stopped parsing never throws, so it never earns a cooldown, and before this existed such a source kept
reporting `ok` and kept being fetched first. Since v0.59.0 a source that is only slow stays `ok` (its `note` still
says it has been slow): `quiet` sends a source to the back of Discover's order, and a slow one still answers.

`note` is one sentence saying what is wrong, or `null` when nothing is. It is written for readers, so it
never contains a hostname, a component name or any part of the recorded error. The operator-facing half of
the diagnosis, which does name containers and config files, is only on the admin routes. Since v0.49.1
`noteCode` is the diagnosis code the sentence belongs to (every code has one sentence), so a client can say it in
its reader's language.

`POST /api/admin/sources/:id/test` (admin) probes a source right now: for a source that has a homepage of
its own it fetches that homepage directly, without the Cloudflare solver, and then exercises the adapter
(search, series, chapters, pages), returning per-step `checks`, the `probe` result and a `diagnosis`.
Extension sources have no homepage to ask (the engine talks to the site, not this server), so for them the
homepage step is skipped and `probe` carries no `httpStatus`: only the adapter's own result. It ignores any cooldown, which is the
point. Since v0.49.0 it records what it found as evidence (`source_health.live_*` and the per-stage
`stages`), which the Health page's *Source health* check reads, and it still never changes the cooldown or
`checked_at`: a diagnostic that changed the diagnosis would let repeated clicks drive a source's cooldown to
its ceiling. The answer adds `{state, stage, ms, recorded}`: `state` is `pass`, `fail`, or `inconclusive`
when the test's own deadline (`SOURCE_TEST_TIMEOUT_MS`, which now bounds every call inside it) ended it before
anything failed, and `stage` is where (`search`, `chapters`, `pages`). `diagnosis.code` is never `ok` when
`ok` is false; it can be `extension_error` (the extension engine answered with the extension's own error)
or `unnumbered` (chapters listed without usable numbers), and `upstream_down` now means only that the engine
itself did not answer or refused Uchiyomi's login. A pass reports `canClear` rather than clearing the
block itself, because the smoke test stops at listing page URLs and never fetches an image byte. The
`probe` is always present: `{httpStatus?, finalUrl?, transport?, looksHtml?, adapterOk, needsSolver}`,
where `httpStatus` is absent when no homepage request was made and `0` when one was made and no HTTP answer
came back — and a live `adapterOk: true` outranks whatever the stored error says, so an extension source
that passes its checks no longer carries a Cloudflare verdict from an earlier afternoon (PR #56). The same
rule reaches the Health page's *Source health* check: a stored error older than the source's last success is
history, not a fix to go and apply, and such a row shows only its live finding. A stored `Cloudflare bypass
currently disabled` diagnoses as `cf_challenge` (public `reason` *This source is protected by a check we
could not get past.*) with an admin `fix` that names the engine's own switch rather than Uchiyomi's solver,
by the names the shipped compose files use, never the development stack's: *The extension engine's own
Cloudflare bypass is switched off. On the Suwayomi engine's container (uchiyomi-suwayomi in the shipped
compose files) set FLARESOLVERR_ENABLED=true and FLARESOLVERR_URL to the same solver address Uchiyomi uses
(http://uchiyomi-flaresolverr:8191 in the shipped files), then recreate it. The v0.37.0 compose files
already set both, so an upgrade that recreates the engine is the fix there.* Since v0.37.0 this route and
the scheduled source check also read the source's slow streak, so `diagnosis.code` can be `too_slow`
(*This source answers, but takes longer than the time it is given.*; before v0.49.1 *…but more slowly than it is
given.*) from both, not only from Discover's health view;
its `fix` names the configured `SOURCE_LATEST_TIMEOUT_MS` budget in seconds (*longer than 8s*).
Since v0.55.10 a streak counts there only while its last over-budget answer is under a day old.
Since v0.49.1 `diagnosis.code` can be `site_offline` (*The site says it is offline (its own page)*; fix *Wait for
the site to come back, or find other sources for its series.*): a site engine (Madara, Manganato) that finds
nothing on a page checks whether the page is the site's own offline or maintenance notice -- small (under 8 KB),
its title or first heading saying so, with none of the engine's own markup -- and fails with that kind instead of
answering an empty list. The sweep then treats the source as one that did not answer (the listing stands, no
empty streak), and the per-stage evidence records the failure with `kind: site_offline`. The cooldowns are not
changed by it: Discover and global search report the failure as they report any other, so an offline site that
someone keeps browsing or searching goes into the normal escalating cooldown (5 minutes, growing to 30). The sweep
skips a source in a cooldown, so the first sweep check after the site comes back can wait up to 30 minutes.

`POST /api/admin/sources/check` (admin) runs the source watchdog immediately instead of waiting for its
daily sweep. It probes every enabled source and smoke-tests its adapter, one at a time because they share a
single Cloudflare solver. Since v0.49.0 it runs in the background: it answers **202** with the progress at
once, and `GET /api/admin/sources/check` reads `{running, by, startedAt, finishedAt, total, done, current,
result, error}` until `running` is false; `result` then holds the verdict per source (each with `state`,
`stage` and `kind`), `needsAttention` (every confirmed live failure except a rate limit, plus moved sites),
`inconclusive` and `notified` (the ids pushed: a push goes out once per new or changed failure, not daily,
and links to Health). It applies only the two fixes that are
verifiable: it follows a site to a new address **after** the new one passes a smoke test (rolling back if it
does not). Everything else is reported with a reason and a suggested fix, and admins get a push notification
for what is new. Answers **409** while a sweep is running (since v0.49.0 with its `progress`, so a client can
follow that one instead). It no longer touches extensions -- that is its own scheduled task,
below, because the engine has to re-read its repositories before "an update is available" means anything.

`GET /api/admin/sources/overview` (admin, since v0.54.0) is every source the server knows, of every kind, in one
answer -- the one Sources section's list: `{sources, attention}`. Each source is `{id, name, kind: builtin|mangadex|
site|extension|pack, lang, pkgName? (extensions), standing, offBy, state, stage, cooldown, offline, main, followed,
withBackup, lastTestedAt, icon, address? (sites), overLimit?}`: `state`, `stage`, `cooldown` and `offBy` are Source
health's own (`ok` when Health has nothing to say), `standing` the series' Sources sheet's, `main` the series whose main source it
is, `followed` the series that follow it without it being their main, `withBackup` of `main` the series a working
follower would take over (the Replace preview's count), `offline` a confirmed site-offline notice, and `overLimit`
(since v0.55.1) `{limit}` on an extension's source the last registration left out because `SUWAYOMI_MAX_SOURCES` was
full -- switched on, offered by the engine, not loaded: not broken, and nothing Replace fixes (Health's frozen row for
its series offers `free_slot` by the same record, and the web's sheet says so with no Replace). `attention` is
`{replace, failingUnused, updates}`: the sources off or failing that are some series' main source, the findings on
sources no series uses (Health's `unused` group), and installed extensions with an update waiting. The sources in
`attention` come first, then by `main + followed`, then by name; switched-off sources last. The engine's own state
stays `GET /api/admin/extensions/status`'s.

`POST /api/admin/sources/:id/retire {how?: 'off'|'remove'}` (admin, since v0.54.0) retires a source no series has as
its main source -- **409** `in_use` with `main` and `messageSaid` (`retire.inUse`) while one does: Replace it first.
Every series' follow of it is dropped with its listing rows; then `off` (the default) switches it off, and `remove`
takes a site added by address out of the site list (`done: removed`), switches an extension's source off in its
extension (`done: switched_off`; the extension stays installed), and only turns anything else off (`done:
turned_off`). It answers `{ok, done, followsDropped}`, audited `source.retire`. `DELETE /api/admin/sources/custom/:id`
answers the same **409** `in_use` while the site is some series' main source.

`PUT /api/admin/sources/:id/age-rating {ageRating: 18 | null}` (admin, since v0.73.0) rates a whole source **Adult
only**, or takes the rating off so its extension's own flag decides again. Adult only is a permission: an account
limited below 18 is refused the source everywhere — `latest`, `popular`, `detail`, `add` and `preview` by id too — as
it is refused one whose extension declares itself adult, and while a request does not carry `adult=1` the source leaves
Discover, search and the latest and popular lists. Nothing rates a source below its extension's flag. The rating is
the settings' `adultSources` list (one list, two ways to write it); `GET /api/admin/sources/overview` reports it as
`ageRating` (18 or null) beside `defaultAgeRating` (18 for an extension that declares itself adult). The id need not be
loaded now. **400** for anything but 18 or null, **409** `too_many` past 200 rated sources (`messageSaid`
`rating.tooMany`). Audited `source.age_rating`.

`GET /api/admin/limits` (admin) is read-only: `{limits: [{key, value, unit}], note}` for the knobs that only
environment variables set (`SUWAYOMI_PAGE_CONCURRENCY`, `SOURCE_LATEST_TIMEOUT_MS`, `SOURCE_TEST_TIMEOUT_MS`,
`SCAN_CONCURRENCY`, `BACKUP_KEEP`, `CACHE_MAX_BYTES`) with the value in effect. Numbers only; no secret is returned.

`PATCH /api/admin/sources/custom/:id` (admin) changes a custom site's `base` address, its `lang`, or both, and
nothing else. The source id is derived from its name and the library is keyed on that id, so editing in place is
the only way to follow a site to a new domain without orphaning every series that came from it. A new `lang`
(v0.62.0; one code, else **400** `unknown_language`) re-picks the chapters of every series that uses the site:
a series in another language never follows the site automatically and never takes its chapters. Adding a site
stores the language its homepage says (`<html lang>`, else `og:locale`), except English, which WordPress writes
for a site left at its default; the add answers it as `lang`, null for the unstated language.

`POST /api/sources/add` answers as soon as the outcome is decided and downloads afterwards. It used to hold
the request until the first chapter had been fetched, measured at 15 to 59 seconds on a real install.
Everything that decides the answer still happens inline and still gets its own status code: **403** disabled,
**404** `no_chapters` (also the answer when every copy the source lists is from a group blocked
server-wide), **409** `duplicate` (with the "add anyway" message), and **200** with `chapters: 0`
for a title already in the library. A successful reply now carries `started: true`, which is what
distinguishes "downloading now" from "already had it" — previously only `chapters === 0` said so.

A successful reply also carries **`seriesId`**: the library id of the series the add landed on — the row it
found already there, the one it minted, the one it revived, or the one it stamped with nothing left to
fetch — so a client can open the series instead of searching for it by title and hoping. One branch cannot
answer with it: a fresh download is answered before the first chapter has been scanned, and until that scan
runs there is no row to name. That id arrives on the job card instead (`GET /api/sources/jobs`, `seriesId`),
which the add dialog is already polling. The id is withheld from a caller who may not see the series, which
an "already in library" answer can name — every by-id route checks the same thing. The **409** `duplicate`
body follows the same rule: `existing` is `{title, source, id?}`, where the lookup behind it deliberately
spans every library on the server (a duplicate is a property of the server, not of the viewer) and the `id`
is added only when the caller may open that series. When every chapter selected is already here, the reply
carries **`alreadyHere`** with `chapters: 0` and `started: false` — and the series still gets its routing,
its floor, its listing and its cover, exactly as a downloading add would.

The body may also name `alsoFollow: [{source, sourceId}]` (at most six): other sources the add dialog
already found carrying the title, to be followed for the new series when they qualify. **Admins only**: a
member's `alsoFollow` is dropped before the add, which then proceeds exactly as with none given (no
judgement, no card) — following is an admin act, as `POST /api/admin/series/:id/sources` is. No search runs
for them. Each is judged on the server once the listing exists — at once for a `chapterFrom: "none"` add,
after the first chapter lands on a download — by two rules that stand in for the plan's human
confirmation. The candidate's own title must match this series' (exact or containing, after normalisation,
alt titles included), else `title_differs`. Then its numbering: the primary must list at least three
numbers (`too_few_listed` otherwise); with an **exact** title and a primary listing at least ten, the
candidate must list at least 90% of the primary's numbers (the fill-scan rule — a copy that runs on past
the primary still qualifies); with a containing title, or a primary listing fewer than ten, the numbering
must agree **both ways** — at least 90% of the primary's numbers listed by the candidate and at least 90%
of the candidate's listed by the primary — else `numbering_differs`, so a sequel that continues past the
primary ("Tokyo Ghoul:re" 1..60 for "Tokyo Ghoul" 1..20) is refused although it lists every number, while
"(Official)" 1..22 for 1..20 (20 of 22 = 0.91) follows. The `coverage` reported for a two-way judgement is
the lower of the two shares. At most as many sources as **Other sources per series** allows (`maxFollowedSources` on PATCH
/api/admin/settings since v0.89.0, 1 to 25 since v0.105.0 and 1 to 10 before; before it `MAX_FOLLOWED_SOURCES`, three by default) are followed per series, in the order
given; a follower this path wrote has no author and reads `auto: true` on the series' sources. The results are not in the
add's answer: they land on the series' job card (below), which a `none` add gets minted for the purpose.

The body may also carry `scanlatorPrefs: {priority, blocked, patienceDays}` (#531), the new series' own release
preferences as the add dialog's Prefer and Block set them. The add chooses the copies it fetches under them, merged
over the server-wide ones exactly as `PATCH /api/admin/series/:id` merges them, and stores them on the series row so
the sweep keeps following them. **Admins only**, as that route is: a member's are dropped before the add. A value
with nothing in it is no choice, and the series keeps inheriting. A title already in the library keeps its own.

One response is deliberately gone: the **429** `blocked` for a source refusing downloads. That can only be
known after the download is attempted, so it now arrives as a failed job carrying its reason. This is also
strictly better than before, where the 429 came back only after the whole chapter attempt had burned its
budget.

`GET /api/sources/jobs` lists downloads in progress, and a card carries `seriesId` once its first chapter
has been scanned in — the add that started it was answered before that row existed. Since v0.49.0 a card that
names no series itself (a Fetch, a fill, a refetch) carries the id of the series row holding its folder. A
finished job is swept a day after it ends (five minutes before v0.47.0); a
**failed** one is never swept, because it is the only record that the download did not work, and it carries
a `reason` naming the source and how far it got (since v0.49.1 with its codes, `reasonSaid`; a run card's and an
activity entry's `reason` too), and since v0.49.0 `left`: the chapters it did not land,
ascending and at most 300, which is what a Try again sends back as `numbers` to `POST /api/sources/fetch` --
only on a failed Fetch or add (`origin` `fetch` or `add`), since a fill's and a refetch's chapters are not ones
that route can take again. Every card carries `origin` (`add`, `fetch`, `fill` or `refetch`). An
add's card also carries `cover: {source, url}`, its source's cover, so the Downloads view can draw it before
the series has a thumbnail of its own. Its starter keeps a card wherever the series lands, without `seriesId`
and `cover` when it lands in a library they cannot browse or above their age cap. `DELETE
/api/sources/jobs/<folder>` dismisses a job that has stopped: since v0.49.0 only its starter or an admin
(**403** for anyone else, answered first; **404**, as for no job at all, for a card the caller is not shown --
Cancel answers the same way), and **409** `running`
for one still downloading — or one whose auto-follow judgement is still running (`autoFollow.done ===
false`), since the follows would still land while the report they belong to was gone. Since v0.50.0 the same route
dismisses a folder's chapters that could not be saved when it has no job card (the scheduled check's, a Check
now's: a Needs attention card of failed chapters alone), on the same terms — **404** when the caller is not shown
any, **403** unless each is theirs or the caller is an admin — and dismissing a job card clears its folder's failed
chapters with it; either way they leave the day's activity feed and the download log. A card whose add named
`alsoFollow` candidates carries `autoFollow: {done, results}` —
`done: false` with no results while the other sources are asked, then one entry per candidate in the order
given, `{source, name, theirTitle, followed, coverage, why}`, with `why` one of `followed`,
`numbering_differs` (under 90% of the primary's numbers listed there or, when judged both ways, under 90%
of its numbers listed here — the rule above), `language_differs` (since v0.52.0, #123: it is in another language than
the series, and nothing was asked), `title_differs`, `unreachable` (threw or timed out — never
mistaken for "lists nothing"), `too_few_listed` (the primary lists under three numbers; nothing was
asked), `not_tried` (the 90-second wall ran out first, or the judgement itself failed before any source
was asked — every candidate then reads so, rather than the card finishing with an empty list), `cap`
(already following two) or `unavailable` (the primary itself, disabled, in a cooldown, not loaded, or
outside the caller's age cap). A `none` add with candidates gets a card with `total: 0, status: "done"`
just to carry this; it lives a day after the judgement ends, so a closed dialog loses nothing.

**Who sees which card** (since v0.49.0). Every viewer gets the cards of the series they can browse — library
access, age cap and the 18+ hide, the rule the series themselves follow — where before cards were filtered only
while the 18+ hide was on, so a member walled off from a library still received its cards' titles. A card whose
folder is not a series yet (an add whose first chapter has not been scanned in) goes to whoever started it and
to admins; a **failed** card goes only to whoever started it and to admins, on top of the first rule. A run's
`current` series is left out by the same rule, for every viewer.

**Reading a chapter before adding it** (since v0.47.0, #91). `GET /api/sources/preview?source=&sourceId=` lists
that series' chapters on the source — the add dialog's own cached listing, one copy per number — as
`{title, content: [{number, title, scanlator}]}`; `GET /api/sources/preview/pages?…&number=` answers `{count}`;
and `GET /img/sources/preview?…&number=&i=` is one page, by index. A chapter is named by its **number** in a
listing the server fetched itself, and a page by its index: no URL and no chapter id from the caller ever
reaches a source, because a site engine's page list is a fetch through the Cloudflare solver's browser, inside
the network. Pages go through the same guard as covers (an extension's only from the engine's own origin),
one at a time per source, and are served as the original bytes, `no-store`, only when they are an image.
Nothing is written. An account with an age limit gets **403** `age_limited`; a disabled source **403**, one in
a cooldown **429**; the messages are generic.

**Cancelling, and the server's own runs** (since v0.47.0, #82). Every card carries `startedAt` and `mine` —
whether this account started it. `POST /api/sources/jobs/<folder>/cancel` stops a running job after the
chapter in flight (its starter or an admin; **403** for anyone else, **409** `not_running` once it has
stopped): what landed stays, a re-fetch puts back every old copy it had set aside and did not reach, and the
card ends `done` with `cancelled: true` and a `reason` saying how far it got; `cancelRequested` is set
meanwhile. The response also carries `runs`: one card per run the server does by itself — `sweep` (checking
every series for new chapters), `repair` (the library repair, `done`/`total` counting its steps, `step`
naming the current one) and `newest` (a bulk "Fetch newest") — each `{kind, startedAt, finishedAt?, status:
running|done|cancelled|error, done, total, fetched, failed, current?: {id, title}, step?, cancelRequested?,
reason?, mine}`. An admin sees every run; the account that started a bulk run sees that one; nobody else
sees any, because `current` names a series that may be in a library they cannot open (and is left out when
the request hides that series anyway). `POST /api/sources/runs/<kind>/cancel` stops one the same way as a
shutdown does — between series and between chapters, never mid-write — and `DELETE /api/sources/runs/<kind>`
dismisses a finished one. Both cancels are audited as `download.cancel`. Since v0.49.0 a repair's card also
carries `repairKind` — `full` for a run of every step (the nightly, Tasks → Run now, Health's *Fix all issues*),
else `fix_short`, `fill`, `retry` or `steps:<a+b…>[:now]` — `label` (the series title or source name a one-row
Health fix is about), `number` (the chapter's, for a one-chapter fix) and `seriesId` (the series `label` names);
`label`, `number` and `seriesId` are left out for a viewer who may not list that series, and whenever `current`
is. A run that cannot download a chapter (a solver reset, a page count, names, directions, or a reset of failed
chapters that names no source and is not `now`) carries `downloads: false`.

**Every chapter coming in** (since v0.48.1). The response also carries `activity: {active, recent}`: each chapter
the server is downloading (`active`, oldest first) or finished in the last day (`recent`, newest first), whatever
started it — `{id, seriesId, folder, title, number, source, origin, status, startedAt, finishedAt?, pages?,
reason?, mine}`, where `origin` is `add`, `fetch`, `fill` (Find missing chapters), `check` (Check for new chapters,
which is also how a newly followed source's chapters arrive), `sweep` (the scheduled check), `repair`, `bulk`
(Fetch newest), `refetch`, `server` or, since v0.49.0, `archive` (the slow archive, below), and `status` is
`queued` (waiting its turn at the source), `downloading`, `done`, `partial` or `failed`. A file already on disk is
not listed. Each viewer gets the series they can browse; a folder that is not a series yet (an add's first chapter)
goes to whoever started it and to admins. Since v0.49.0 `recent` survives a restart: every finished chapter is also
written down (kept a week), and the last day of it, at most 500 entries, is read back when the server starts, with
fresh `id`s. Since v0.49.1 a `partial` chapter that is whole now (the completion pass filled its pages, or a later
download wrote it whole) reads `done`, there and in what is written down; and the slow archive's first chapter of a
series the library holds nothing of, scanned into the library at once, is listed once the library holds it.

**The slow archive** (since v0.49.0, #117). `POST /api/sources/archive {seriesIds}` (1-500) queues series to be
fetched a chapter at a time, paced per source — by default four chapters an hour per source, a random 1.5-4 s
between pages, one page at a time, a jittered break after each chapter (never under 45 s) and now and then a long
one — so a whole back catalogue comes in over nights or days without the site ever seeing a burst. Admins and
members with `canDownload` may, for series they can see, when every source the series follows is inside their age
limit; each id answers `{id, title?, outcome}` with `queued`, `already`, `nothing` (nothing left to fetch below its
boundary), `unrouted` (no source of it is loaded), `denied` (a source outside the age limit) or `not_found` (no
title — also for a series the caller cannot see). Audited as `download.archive`. The archive owns the listed
numbers below a boundary — the series' floor, else a hair above the newest listed number; a series with no listing
yet gets one at its first turn, and one whose numbering waits for a review (#116) gets it at its first turn after
the renumbering settles, in the numbers the series keeps (meanwhile `waiting.why: 'renumbering'`) — and the sweep
keeps the new releases above it (it reads the higher of the floor and the boundary while an archive is queued or
paused); `chapter_floor` is never changed while it runs, and its
finish clears a Latest-N floor only if it is still the one it started from. It never searches other sites or
follows new ones. It waits for every sweep, repair and source check, for the admin's pause and hours, for the disk
floor, for anybody else's download on the same source or series, and for a source's cooldown; a refusal (403, 429)
leaves that source alone 1 h, 3 h, 12 h, then a day, and the series stays queued, and a listing that cannot be read
is asked for again on the same ladder, per series (`waiting.why: 'listing'`, with `until`). Its chapters carry
`origin: archive`, never count as Updates (the series' seen count rises with them) and send no notification.
`POST /api/sources/archive/<seriesId>/pause` and `.../resume`, and `DELETE /api/sources/archive/<seriesId>` (stop,
or dismiss a finished one; audited as `download.archive_stop`) are for whoever queued it or an admin (**403**
otherwise, **404** to one who cannot see the series, **409** `done` for pause and resume on a finished one); a
chapter in flight finishes either way. The queue is `archive` on `GET /api/sources/jobs` (and alone on `GET
/api/sources/archive`): `{paused, perHour, window, waiting?, series: [...]}`, each row `{seriesId, title, state,
direction, done, left, failed, bytes, mine, current?, nextAt?, etaMs?, waiting?, attention?, queuedAt, startedAt,
finishedAt?, note?}`, limited to the series the viewer can browse; `waiting.why` and `attention.why` take the
values openapi.yaml's `ArchiveSeries` lists, and `left` never counts a chapter that has landed and waits for the
library scan. The rows are read at most every ten seconds, unfiltered, and filtered on every call, so one viewer's
answer is never another's. A finished row is listed for a day, or until dismissed when it left chapters behind
(`attention.why: 'finished_with_gaps'`, with `note {capped, held, blocked}`). `POST /api/sources/add` takes
`archive: true` ("Archive the rest slowly") and answers `archive` with the outcome: `later` on a download, which
queues the rest once the first chapter is in and the listing is written, and starts on it when the add's own
chapters are in; `later` too when the add left the series' numbering for an admin's review (a folder that already
held chapters, below): it is queued, and where it starts is placed
once the renumbering has settled, in the numbers the series keeps; `nothing` when the selection was the whole
listing.
`GET /api/series/:id/listing` gains `archive` (the series' row, or null) and ghosts with `why: "archive"`, and
`POST /api/sources/fetch` answers **409** `busy` while an archive chapter of the series is in flight. Since v0.49.1
the listing's `archive` carries `pausedForAll`, the admin's pause of every archive (`paused` on the queue), which a
queued row's `state` does not show: a viewer who may not download cannot read the queue. The pacing is
the admin's, on `PATCH /api/admin/settings`: `archivePaused`, `archivePerHour` (1-30),
`archiveWindowFrom`/`archiveWindowTo` (0-23, the server's local hours, together or not at all) and
`archiveMinFreeGb` (1-2000); `GET /api/admin/settings` reads them back as `archive_paused`, `archive_per_hour`,
`archive_window_from`, `archive_window_to` and `archive_min_free_gb`, plus `archive_free_gb`, the GiB free under
the download root now. `POST /api/admin/update` now runs as the scheduled sweep does, so it answers **409** `busy`
while a sweep or a repair runs, and **500** when the sweep itself fails.

`GET /api/sources/popular?source=<id>&page=<n>` is the same listing sorted by the source's OWN popularity,
not by anything this server computes: it is the page each site already publishes, reached with a different
sort. Every guard on the newest listing applies identically. A source that cannot offer one reports
`popular: false` and is simply not asked. Note the two listings are cached separately, so asking for one
never serves the other, and an empty *popular* page is deliberately not treated as evidence that a source's
parser has drifted, the way an empty *newest* page is.

`GET /img/sources/icon/<id>` returns a source's own icon at 64px, resolved from the extension's declared
icon or, for a site added by URL, from the site's own favicon. A source with no findable icon gets a
lettered tile rendered here rather than a 404, so clients never need a fallback and a missing icon does not
log a console error in every visitor's browser. Either answer is cached, so a source without an icon costs
one lookup rather than one per page load.

`GET /api/sources/latest?source=<id>&page=<n>` is bounded at `SOURCE_LATEST_TIMEOUT_MS` (default 8000) per
source — `SOURCE_LATEST_SOLVER_TIMEOUT_MS` (default 45000) since v0.59.0 for a source behind the Cloudflare solver —
and cached server-side for ten minutes per source and page, with concurrent requests for the same page
collapsed into one outbound fetch. A source that times out on page 1 is recorded as slow (later pages are not
evidence, since v0.59.0), and a run of slow answers earns a short fixed breather. During a breather earned by
slowness alone, a page with nothing cached is still asked for (since v0.59.0); during a failure's cooldown the
cached page, or nothing, is served. `GET /api/sources/popular` follows the same rules.

Since v0.56.0 every item of `latest`, `popular` and `search` (and every card of `search-all`) carries:

* `work`: the key a client folds cards by. `lib:<id>` when the library holds the work, `al:<id>` / `md:<id>` /
  `mu:<id>` when AniList, MangaDex or MangaUpdates said which work the name is, else `n:<key>` (the name, folded).
  It is never empty: a name that folds to nothing is `s:<source>:<sourceId>`.
* `owned`: the library holds the work in any language, by the source series it came from or follows, any name it
  goes by (a followed source's own name included), or its AniList link. The app leaves these out of Newest,
  Popular and Trending, and marks them in search.

`inLibrary`, `librarySeriesId`, `libraryLangs` and `lang` keep their per-language meaning.

`search-all` folds its cards by `work`, so one card may carry providers whose titles differ.

`GET /api/discover/works?keys=<k1>,<k2>,...` takes up to 200 work keys and answers what each is now:
`{works: {<key>: {work, owned}}, pending}`. An `n:` key whose name has been placed with a work since comes back as
that work. `pending` is how many of the keys are still being looked up.

Admin settings carry `discover_lookups` (`PATCH` takes `discoverLookups`). It is Admin → Settings *Match Discover
titles online*.

**Trending and Because you read** (since v0.61.0). `GET /api/discover/trending?country=KR|JP|CN` (KR, manhwa, when
absent; anything else is **400**) answers `{content, pending}`: AniList's trending titles of that country of origin --
never 18+ on AniList, never a light novel, never one the server holds -- each with `cover` and, since v0.98.0, `coverXL`
(the same cover at its largest). With Show 18+ off, a title carrying a genre the admin named as adult is left out of the
answer. Since v0.98.0 each country's list is stored on the server and answered from that copy at once, after a restart
too, and refreshed in the background once it is six hours old; `pending: true` (with an empty `content`) only while a
server that has never stored one is still fetching it -- ask again in a few seconds. `GET /api/discover/because`
answers `{seed, seeds, content}`, `content` in the trending shape plus `because: {id, title}`: what AniList's readers
recommend after the caller's last five read series with a finished chapter (that they may list, in a library with
AniList lookups on and a checked link), one from each in turn, at most 30, less what the server holds and what is 18+
for them. Each item's `because` is the series it came from; `seeds` lists those series and `seed` is the first of them
(`null` with nothing to show). Before v0.98.0 it was one series' recommendations, `content` without `because`. Both sit
behind the `canDownload` gate below; neither asks AniList for anything about the library.

**Recommended for you** (since v0.71.0). `GET /api/discover/recommendations` answers `{content, sources, pending}` from
the trackers the caller has connected (AniList and MyAnimeList seed it; any other connected list only adds to what is
left out). It sits behind the same `canDownload` rule as the rest of Discover: **403** for an account that may not add
series, before anything reads its trackers.
`content` is ranked, at most 40, and each entry carries `title`, `altTitles`, `cover`, `score` and `sources` -- the
services that suggested it and, for each, the series of the caller's own it came from (`because`). `sources` says, per
connected service, how many titles are on the list and how many of them seeded. Left out: everything on any connected
list under any status, what the library holds (by name, as Discover's index knows it), light novels, and what is 18+
for the caller as every Discover rail judges it -- an adults-only title past their age cap, and while they hide 18+ one
in a genre the admin named adult -- with a title no service rated failing closed for a caller hiding 18+ or capped below
it. The series named in `because` are judged the same way, and a series of the library counts only when the caller may
browse it, in a library with AniList lookups on, through a checked link. It is answered from two caches
(`tracker_list_cache`: the list, read at most every 12 hours; `tracker_rec_cache`: what readers recommend after a title,
once per server per 14 days) and waits up to 8 seconds for a first refresh; `pending: true` says one is still running.
An account with nothing connected gets an empty `content`, and nothing is asked of any service. `Cache-Control: no-store`.

**Personal Discover choices.** `GET /api/discover/state` answers `{tab, saved, hidden}` for the authenticated account.
`tab` is `for-you` (the default) or `sources`; `PATCH /api/discover/state` with `{tab}` remembers it across devices,
merging other account settings. `saved` contains normalized cards: `{key, id, title, cover, coverXL, banner,
description, genres, score, chapters, status, country}` with unknown metadata null or empty. `hidden` contains work
keys and their known title aliases. These responses are `private, no-store` with `Vary: *`.

`PUT /api/discover/items/:key` takes `{saved?: boolean, hidden?: boolean, item?: {title, ...}}`, with at least one
action. The key is `al:<positive AniList id>`, or `t:<NFKC, lower-case, letters/marks/digits-only title>` when no ID is
known. The optional title is a matching hint only: the server resolves saved metadata and its adult rating from
existing trusted catalog caches. Client-supplied art, synopsis and safety labels cannot replace it. Saving an unknown
or forbidden title answers the same **404**. Feedback never calls an external service, creates a library series or
downloads chapters. An account may keep up to 1,000 saved/hidden choices; adding beyond this answers **409**.

Saving and hiding are independent: `{hidden:false}` restores a rejected title while retaining its saved state.
`DELETE /api/discover/items/:key` clears both choices for that title; `DELETE /api/discover/hidden` resets rejections
while preserving saved titles. Hidden choices suppress the caller's trending, recent-read and tracker recommendations.
Saved cards are judged against the caller's current age cap, 18+ reveal and configured adult genres on each read.
All endpoints require authentication and Discover's existing add-series permission; no account ID is accepted from
the client. Private tracker entries and private local reading never seed new online recommendation requests.

Responses worth handling: **200** with `message: "already in library"` if you have that exact series already,
and **409** `duplicate` if a series with the same title came from a *different* source — retry with
`"force": true` to add the second copy anyway.

**403 on the whole `/api/sources/*` surface.** Two account settings gate these routes, and both are enforced
server-side rather than only in the app:

* A non-admin whose `canDownload` permission is off is refused on **every** route in this group, not just
  `add` — listing sources, searching, browsing newest, series detail and the job list all return `403`.
* An account whose `max_age_rating` is set below 18 cannot reach a source its extension declares adult. Such
  a source is omitted from `GET /api/sources` entirely, refused with `403` by id on `latest`, `search`,
  `detail` and `add`, and silently dropped from the `find` and `search-all` fan-outs (a fan-out has no single
  source to refuse). Sources with no adult signal at all — built-ins, packs, custom sites — count as not
  adult, the same way an unrated series stays visible.

Because these responses differ per account, do not cache them in anything shared. The app's service worker
explicitly excludes `/api/sources*` for that reason.

To add a whole *site* rather than one series, that is `POST /api/admin/sources/custom` (admin scope).

**Search everything at once**

```bash
curl -H "Authorization: Bearer $TOK" "https://your-server/api/sources/search-all?q=solo+leveling"
```

Since v0.40.0 this answers before the slow sources do. `GET /api/sources/search-all?q=<term>&wait=<ms>` returns
when every source you may reach has answered, when `wait` milliseconds have passed (clamped to
`SEARCH_FIRST_ANSWER_MS`, default 6000; omitted means that maximum), or `SEARCH_GRACE_MS` (default 1500) after
the first source that had results — whichever comes first. `content` keeps its shape (title-grouped cards, or
one rail per source with `groupBy=source`; a card for a title already in the library carries `inLibrary: true` and,
since v0.50.0, `librarySeriesId`, the series it opens — as do the results of `search`, `latest` and `popular`);
beside it, `sources` lists each source you may reach with a `state`
(`ok`, `empty`, `timeout`, `failed`, `pending`, or `skipped` with `why: disabled | cooldown` for one that was
not asked at all), `pending` counts the ones still being asked and `asked` the ones asked at all. While
`pending` is above 0, repeat the same request with a short `wait` (`wait=0` reads what is there without
waiting): the sources keep answering into a server-side entry keyed by the normalised term and kept for
`SEARCH_TTL_MS` (default 300000, at most `SEARCH_CACHE_MAX` = 50 entries), which is why the same search typed
again — by anyone — answers at once. The entry is shared, but every answer is filtered to the caller's own
reachable sources: an age-capped account neither starts nor sees an adult source that another account's search
asked. Each source is bounded at `SEARCH_SOURCE_MS` (default 20000; the solver budget for a source behind
Cloudflare) and asked through a pool of `SEARCH_CONCURRENCY` (default: `SCAN_CONCURRENCY`, itself the solver's
slot count) at a time, one lane for solver-fronted sources and one for the rest; a source that outruns its
budget is recorded as slow (never as a failure), one that throws is recorded against its health, and one that
is disabled or in a cooldown is skipped rather than asked — exactly as the newest listing treats them.
`sources=a,b,c` (at most 200 ids) asks only those, narrowing exactly as `source=` does: never past the sources the caller may reach.

`&source=<id>` asks only that one source, which is what Discover sends while it is filtered to a source. It
narrows the set described above and never widens it: an adult source without `adult=1`, one above your age
limit, or an id that does not exist asks nobody and answers the empty shape. The entry is still keyed by the
term alone, so a narrowed search reads whatever a full one already heard, and the other way round.

Since v0.55.4 ([#158](https://github.com/AngeloSha/uchiyomi/discussions/158)) `&rating=all|safe|adult` filters the
answer for 18+: `safe` (Discover's *Hide 18+*) leaves out every result known to be 18+, `adult` (*18+ only*) keeps only
those, and `all` (the default; anything else reads as it) keeps everything. A result is 18+ when its source is (an
extension that declares itself adult, or one on the source list of Admin → Settings → 18+ filter), when MangaDex rates
the title erotica or pornographic, or when one of its genres is on the 18+ filter's genre list (trimmed and case-blind,
as the library compares them). It is not 18+ when MangaDex rates it safe or suggestive, or when it names genres, the
genre list has some, and none of them match; otherwise it is unknown — kept under `all` and `safe`, left out of
`adult`. A card is 18+ when any of its providers is — except that, since v0.55.5, a provider that is 18+ only because
its extension declares itself adult counts only when every provider of the card is such a one (the flag covers a whole
site, and general sites carry it too) — else safe when any is. Each card, each provider and (with
`groupBy=source`) each result carries `rating: adult | safe` when known, and nothing when not. The filter runs on the
caller's own answer before the 30-card cap, never on the shared entry. An account whose age limit is below 18 is held
to `safe` whatever it asks, and so is every request without `adult=1`: with Show 18+ off the search hides 18+ titles
from sources that are not adult themselves too (MangaDex's erotica, a genre on the list), which it did not before
v0.55.4. The answer's top-level `rating` says which filter it applied.

`GET /api/sources/detail` is cached for ten minutes per source and series (it was ninety seconds), and
concurrent requests for the same pair — the add dialog's pre-warm and the pick that follows it — collapse
into one outbound fetch. A failed lookup is never cached, so an immediate retry asks the source again.

**Check the library for problems** (admin scope)

```bash
curl -H "Authorization: Bearer $TOK" https://your-server/api/admin/health
```

Returns the same checks as the admin Health page: chapter gaps (since v0.55.0 counted between plausible numbers only:
a chapter numbered far beyond the rest is the impossible-number check's, never a gap of thousands -- the repair's gap
step counts the same way), truncated downloads, duplicate series, impossible chapter numbers, failing sources, the last library scan (`library-scan`: folders it could not index,
and since v0.48.2 folders it could not look into at all), and since v0.48.2 `downloads-missing`: every chapter
file in the downloads folder that is not in the library, per folder, with the reason when the scan knows it, and
since v0.50.0 `saved-twice`: series where two sources' splits of one chapter are both on disk, each item with
`bookIds` and `numbers` for the files that arrived later and the `delete` action (nothing is deleted by the check
itself), and since v0.52.0 `folders-twice`, only while the downloads folder sits inside the library or the library
inside it (by path, or met by the last scan's walk however it was mounted): `warn`, one item naming where, and the
fix in its note -- every chapter in the inner folder is otherwise scanned twice. Each check reports `status` (`ok`,
`warn`, `problem`), a
one-line `summary`, and the individual `items`. A check is `ok` exactly when none of its items is a finding:
an item flagged `info` is listed for reference (a source you turned off, a source no series uses, a chapter
already confirmed short, a gap the nightly repair has already searched for) and never decides the verdict.
Useful as a nightly cron that emails you only when `status` isn't `ok`.

Since v0.72.0 three more checks: `disk` (the downloads disk's free space -- `problem` below `MIN_FREE_GB`, where new
downloads stop, `warn` below the slow archive's floor while it has a series queued, else one `info` row -- and a
library or download folder that cannot be opened or is empty while chapters are recorded in it; only its first
entry is read), `trackers` (each member's tracker connection the tracker refused, whose last sync failed, or whose
sign-in ended or ends within 14 days; within 30 days `info`) and `files` (per series, the chapter files the nightly
page count found no page in, from its stamps alone, with `bookIds`/`numbers` of the ones Uchiyomi downloaded itself
and the `refetch` action: POST /api/admin/series/{id}/chapters/refetch with those `bookIds`). All three can be ignored;
none deletes anything. `GET /api/admin/health?view=series` adds `bySeries`: every series with a finding on a card
about one series at a time (a duplicate pair aside), grouped from each card's whole list rather than the 50 rows a
card carries, as `[{seriesId, title, status, findings: [{check, item}]}]`, worst first.

`POST /api/admin/health/ignore` (since v0.48.3) takes `{check, key, ignored}` and ignores one finding, or stops
ignoring it: the finding is then reported greyed (`ignored`, `info`), stays quiet while what it is about (a gap's
missing runs, a folder's files, since v0.72.0 how bad a disk finding was and what was wrong with a tracker sign-in)
is part of what was ignored, and its ignore is forgotten once it has been gone for a week. Short chapters use
confirm-short, which already records the same judgement.

**Fix everything** (since v0.55.0). `POST /api/admin/health/autofix` (`{}`) starts one background run that drives
every Health card it can to green -- 202 `{ok, runId}`, or 409 `{error: 'busy', running}` beside another run
(`autofix`), a repair (`repair`), a Find or Replace (`find`) or a chapter sweep (`sweep`); a repair and a Find started
beside it are refused in turn (`POST /api/admin/sources/find` answers 409 `autofix_running`). Its ten phases, in
order, reuse what Health's own keys run: `preflight` (the engine and the solver), `scan` (the library scan and the
page count), `solver` (the repair's solver step, interrupted renumbers finished, the engine's Cloudflare helper
connected when Health's engine row offers it and `FLARESOLVERR_URL` is set), `sources` (failing, inconclusive and
blocked sources Tested, a block cleared only after a passing Test -- since v0.55.1 a source whose row is a rate limit
is not Tested and a rate limit's cooldown is never cleared; Replace with turnOff for every source some series
has as its main that is off, failing or uninstalled -- never for a setting or behind a solver that is down; failing
sources nothing uses retired), `duplicates` (two-language pairs linked as editions; same-language copies merged only
when their AniList entry, language and titles or chapter lists agree, keeping the copy that still updates), `numbering`
(a renumbering plan applied only when the plan built at the apply is clean), `chapters` (the repair's failures, short
and gap steps, uncapped but paced; since v0.55.1 it leaves alone every source cooling down or rate-limited when it
begins -- `status` stays `rate_limited` until a download succeeds -- resetting none of its failed chapters and listing,
fetching or searching nothing through it; what such a source holds back, and every chapter a rate limit failed, is
`clears` (`autofix.clears.cooldown` {name}, `at` the cooldown's end while one runs), never `needsYou`), `extensions`
(extensions installed in the series' language for series no source carries or gaps nobody had, only that language's
source switched on, kept only when a series now reads through it; since v0.55.1 one at a time with no cap unless
`AUTOFIX_INSTALLS` sets one, until every such series is carried or the run's time is spent -- the next run continues
down the list -- in this order: the series' own translation groups naming the package, then its downloads a day (its
apk and jar on the repository's GitHub releases, read at most once a day, the last answer kept while GitHub cannot be
reached; since v0.55.3 over at most the week since their release, which is when a release is downloaded, so a site
many read is no longer ranked under a webcomic rebuilt last week; no package is ever skipped for its count), then its
version code, then its name; an 18+ package only for a series rated 18+, after the others; never a
package already searched in vain for that series within 30 days; a package that carries none removed at once, before
the next is installed), `files` (the later copy of a chapter saved twice deleted when the kept copy is complete,
impossible chapter numbers deleted, with the delete route's guards) and `recheck`. It never presses Ignore.
`GET /api/admin/health/autofix` answers `{run, last}` -- the live run and the newest finished one -- and
`GET /api/admin/health/autofix/:runId` one run; `POST /api/admin/health/autofix/stop` stops it at its next safe point
(`{ok, stopping}`), never inside a merge, a delete or a renumber. A run is `{id, status, startedAt, finishedAt?, by,
origin, phase, phaseIndex, stopping?, current?, summary?, log?}` (`origin`, since v0.70.0: `nightly` or `manual`) (`stopping` from Stop until its safe point, for every
viewer), every sentence a `Said` (`autofix.*` codes): `summary` is `{green, again, done, clears, needsYou}` -- `green`
when nothing but Needs you is left, `again` when something a run could still change is left (what this one did not
get to: stopped, or out of time, searches, Tests or installs -- `clears` says "the next Fix everything continues"),
`done` one line per kind of thing done (at most twelve, with `items`), `clears` what ends by itself (with `at`),
`needsYou` what only a person can do, each with its one action (`{kind: 'health', check}`, `{kind: 'open', href}` or
`{kind: 'settings', key}`), and only once every phase that works on that card ran to its end. Runs are kept in the
repair history (`GET /api/admin/tasks/repair/runs`, kind `autofix`, with `result` `{phaseIndex, summary, log}`) and
audited as `library.autofix`. A line that names a series by title carries `params.seriesIds`, the series it names, and
`current` carries `seriesIds` beside its `title` (since v0.55.1): for an admin who hides 18+, here and on the routes
above, a line or a title naming a series their 18+ switch hides is left out -- judged on the series as it stands, a
merged-away one included -- and so is one written before v0.55.1, with no ids, whatever it names. While one runs,
`GET /api/sources/jobs` carries its card to admins (kind `autofix`, `done`/`total` its phases, `step` the phase).
Settings' `nightlyMode` (`repair` | `autofix`) chooses what the nightly runs. Since v0.55.1 the extensions phase says
what it did in one `done` line, `autofix.done.tried` {n, names, more} (the packages tried, naming those kept) or, when
it kept none, `autofix.done.triedNone` {n} (`autofix.done.installed` and `autofix.done.uninstalled` stay for runs kept
from before). What a run keeps of the packages it searched in vain, for the next runs (`tried`, naming the series each
was searched for), is in no route's answer.

`GET /api/admin/health/summary` (since v0.48.0) is the cheap question the app's header asks: the last report
boiled down to `{at, worst, count, headline, key, checks}`, answered from what the Health page or the server's
own six-hourly run stored, never by running the checks. `key` changes only when *which* checks found something
changes, so an alert dismissed for one problem comes back for a new one. Since v0.49.1 each of `checks` (worst
first) carries `summarySaid`: `headline` is `checks[0]`'s title and summary in English, and a client words it from
the check's id and those codes.

**The server's sentences as codes** (since v0.49.1). Every sentence the Health report, the downloads and the
numbering and extension-settings routes write in English also comes as codes, beside it: a `Said` is `{code,
params?, join?}` — `code` stable (`gaps.live`, `sources.failing`, `job.partial`, `renumber.onDisk`,
`pref.noChoice`, a diagnosis's `fix.moved`…), `params` what fills it (counts as numbers, moments as ISO strings,
names, file names and a system's own error text as strings), and, in a field that is a list, `join` how a part
joins the one before it (`clause` "a; b" when absent, `sentence`, `then` — a sentence that opens on a name, left as
it is — `period`, `dash`, `dashCap`, `paren`, `colon`, and since v0.53.0 `dot`, "a · b").
The fields: a check's `summarySaid` and `noteSaid`, an item's `detailSaid` and `titleSaid`, a diagnosis's
`fixSaid` (its `reason` is its `code`'s sentence), a download card's and an activity entry's `reasonSaid` (a list),
a run card's `reasonSaid`, a refusal's `messageSaid`, and a numbering answer's `errorSaid`. The English is
unchanged and always there: a client that does not know a code shows it, and the web app does exactly that for a
whole line when any of its codes is new to it. Moments are ISO so a client says them in its reader's time zone;
the English prints them in UTC with no zone. The codes and their English are `bff/src/lib/said.ts`.

Since v0.41.0 an item also carries what can be **done** about it, so the same finding is actionable from a
script: `actions` is an ordered list of `fix_short`, `confirm_short`, `delete`, `fill`, `retry`, `test`,
`unblock`, `disable`, `merge`, `solver_reset` and, since v0.49.0, `engine_solver`, `renumber` and `keep_numbers`
(below); `bookId`, `bookIds`, `seriesId`, `seriesIds`, `sourceId` and
`keep` (the copy a duplicate pair should keep: since v0.57.0 one in a work, then the one whose main source still
works — usable or cooling down — then most live chapters, most readers, the older row) are the ids those actions
need, and since v0.57.0 a duplicates row carries `copies`, in `seriesIds` order, `{id, chapters, source: {id, name,
standing} | null}`, `standing` one of `usable`, `cooling`, `failing`, `off`, `not_loaded`: what the merge dialog shows
of each copy; `number`/`numbers` are the chapters it is about (a gap item carries at most
100 numbers, an impossible-number item at most 20 ids); and `fixed` `{at, what}` says what has already been
decided or found — `confirmed short at the source`, or what the repair's gap search concluded — which is
what greys the row. Since v0.49.0 an item may also carry `outcome` — what the last attempt found, from
stored rows: `{kind: 'gaps', at, why, followed, coverage, fetched, landed, sweep, capped, unfillable, scanned}`
(the gap `detail` is now `<n> missing — <ranges>` alone; the conclusion it used to end with lives here),
`{kind: 'short', at, why, asked?, answered?, best?, hunt?, missing?, by?}` (why a short chapter was left, or
`partial` for one saved with placeholder pages, which is offered `confirm_short` only), or `{kind:
'failures', firstAt, lastAt, attempts, resetPending}` (`firstAt` is the first failure, which a Retry now no
longer resets) — and `caveats: [{action, code, until?}]`, what an action will not be able to do, said before
it is pressed (`fill`: `updates_paused`, or `archiving`, below; `retry`: `source_cooling_down` with `until`, or
`source_off`). The gaps outcome's `why` is the repair's verdict (`followed`, `no_candidate`, `cap`, `off`,
`cooldown`, `listed`), or since v0.49.0 `posting_order` — the series is numbered by posting order, so no other
source is searched — or `archiving`, below.
`fix_short`, `fill`, `retry` and `solver_reset` are `POST /api/admin/tasks/repair/run`
with the matching `only` and target; `confirm_short` is `POST /api/admin/books/:id/confirm-short`, and on a
row that already carries `fixed` it is the withdrawal (`{confirmed: false}`); `delete` is `POST
/api/admin/series/:id/chapters/delete`, `merge` is `POST /api/admin/series/:id/merge`, `keep_one` is `POST
/api/admin/series/:id/chapters/keep-once` (no body: the series' chapters held twice, paired as they are when it runs;
the row's `pairs` is how many), and `test`/`unblock`/`disable` are the existing `POST /api/admin/sources/:id/...`
routes. Nothing on this page acts on its own: the destructive ones, `delete`, `merge` and `keep_one`, are the ones the
nightly repair never does.

**Source health and the extension engine** (since v0.49.0). The `sources` check reads the per-stage evidence
(#115): each of its items adds `evidence` (one line per stage, `search`, `chapters`, `pages`, `images`, each
`{stage, state: 'ok' | 'fail' | 'unknown', at, by: 'test' | 'sweep' | 'traffic', kind: 'error' | 'empty' |
'unnumbered' | 'site_offline' | 'rate_limited', error}`), `tested` (the last Test or daily check: `{at, by, state: 'pass' | 'fail' | 'inconclusive',
stage}`), `diagnosis` (`{code, reason, fix}`, the admin half) and `series` (how many series use the source), and
its `title` is the source's name (its id only when no name is known). A confirmed failure — a failed live check, or
three failures in a row at one stage from traffic — is a finding whether or not a series uses the source, and an
ignore of it covers the stages failing when it was made; a test that ran out of time and a failure unchecked for
seven days are `info`. The check itself carries `testMs`, how long one Test may take (`SOURCE_TEST_TIMEOUT_MS` plus
8 s), for a client's clock. A new check, `extension-engine`, is there when an engine is set up or series depend on
one: `ok` while it is off on purpose (one `info` item counting those series), `warn` with exactly one item while it
does not answer, and otherwise whether its own Cloudflare helper is in use — an item with the new action
`engine_solver` (`POST /api/admin/extensions/solver`) when the helper is off or points at `localhost`, a finding
only while an extension source is seen behind Cloudflare. When the engine's setting cannot be read (just now, or
ever, on an engine too old to report it) while a source fails with the engine's own *Cloudflare bypass currently
disabled*, the check is `warn` with the summary *It cannot use its Cloudflare helper*, and `engine_solver` where
there is a setting to write and a helper (`FLARESOLVERR_URL`) to share. A `frozen-series` item for an extension
series now names the engine when it is the reason (*can't be reached because the extension engine isn't answering*
/ *is off*).

**Source health's groups** (since v0.53.0). Every `sources` item carries `group`: `affected` (a finding on a source
series use), `unused` (a finding on a source no series uses — a confirmed failure is a finding whatever uses it, so
it is grouped apart rather than hidden), `quiet` (listed for reference: a cooldown on a source nothing uses, a test
that ran out of time, a failure unchecked for seven days, an ignored finding) or `off` (switched off, with `offBy`:
`admin` under Providers, `extension` in Admin → Extensions, or `language` for a language hidden in every extension —
where it comes back on). The check lists them in that
order: `affected` by series, most first, then blocked or failing before slow or empty; the other three by name.
`state` is the row's one state — `blocked`, `failing`, `slow`, `empty`, `inconclusive`, `untested` or `off` — with
`stage` for failing, inconclusive and untested, and `cooldown` `{status, until}` for blocked (`until` null when no
cooldown is set), so a client picks a row's words and its one key without reading `detail`; `icon` is true when the
source has an extension's logo, which `GET /img/sources/icon/:id` serves. The summary counts the first two groups —
*3 sources your series use need a look · 5 sources nothing uses are failing* (`sources.affected`,
`sources.failingUnused`, joined by `dot`) — and with neither says *All sources are working* (`sources.working`), or
*Nothing is failing that your library uses* while quiet rows are listed. The status is decided as before: `warn`
while any finding remains.

**A rate limit is a cooldown, never a failure** (since v0.55.1). A stage failure in the words of an HTTP 429 (*0/32
pages downloaded (HTTP 429)*, *too many requests*, the words `classify` files as `rate_limited`) is recorded with
`kind: 'rate_limited'` in the per-stage evidence, and one recorded before as `error` is read the same way. It is
never a current failure: its `sources` row is `blocked` with `cooldown.status: 'rate_limited'` (`until` null once the
cooldown ran out or a passing Test cleared it, while the evidence stays open until a download succeeds), it never
offers `replace_source`, the source's `standing` is `cooling` (so it still carries its series and is never a
`frozen-series` cause), and `GET /api/admin/sources` leaves it out of `failing`. The downloader's stored words for a
refused chapter name the refusal it blamed -- *HTTP 429*, *HTTP 403* -- never a worse page status beside it.

**Removing a source keeps downloads by default.** `DELETE /api/admin/series/:id/sources/:sourceId`
keeps all chapter files, rows and reading progress. For explicit follower cleanup, `GET
.../sources/:sourceId/leftovers` returns `{chapters, numbers, readers, lastSource, confirmation}` after fresh
nonempty remaining-source listings. `POST .../sources/:sourceId/cleanup {confirmation}` rechecks the exact
preview, deletes only downloaded chapters uniquely supplied by that follower, and detaches it atomically.
It also removes those chapters' progress, bookmarks/offline records, and unique by-number marks/failures.
The response is `{ok, purged: {removed, bytes, left[]}}`; `left` names files that could not be deleted, in which
case `ok` is false and the source remains followed. Cleanup never deletes a chapter another source lists.

A changed/expired preview is 409 `preview_changed`; an unavailable, empty or incomplete remaining listing is
409 `listing_unavailable`; an active writer is 409 `busy`. To clean up the main source, first make a replacement
main and keep the old main as a follower (`primary_source` otherwise). The last source's files always stay.
Cleanup holds its writer claim before eligibility reads and protects the source/listing snapshot during file
and row deletion. The audit event is `series.source_leftovers`. `POST
/api/admin/series/:id/chapters/unlisted {bookIds}` answers `{unlisted}` for the delete dialog's warning.

**A blocked group's downloaded chapters** (#396). Blocking a group hides its chapters at once but never deletes a file.
`GET /api/admin/blocked-chapters[?seriesId=]` counts what a block left on the shelf, as `{chapters, series, readers,
books[]}`: one-chapter files in the download folder whose number is listed with every copy blocked (or listed by
nothing, on a series with a listing) and whose stamped group is blocked under the series' effective blocklist, deleted
chapters included. `POST /api/admin/blocked-chapters/purge {bookIds}` removes, per series under its writer claim and
row locks, those of the given ids still eligible -- file, row, progress, bookmarks/offline records and the by-number
marks/failures no other row holds -- and answers `{ok, removed, bytes, left[], busy[]}`. A series being changed is
skipped (`busy`); an unwritable download folder is 409 `refused`. The audit event is `series.blocked_purge`.
A number every listed copy of which is a blocked group's qualifies however many groups listed it: a wrong number other
groups copied goes once each of them is blocked, never while one unblocked group still lists it. **Block & remove**
from a chapter: `POST /api/admin/series/:id/block-groups {groups, selected?, bookIds?}` adds the groups to the
series' own blocked list (un-ranked, patience kept) and re-resolves its listing in one transaction (audited as
`series.settings`), then removes those of `bookIds` -- this series' only -- still eligible, as the purge does. It
answers `{ok, blocked, found, cleared, removed, bytes, left[], busy[]}`; `found` is `{chapters, series, readers,
books[], groups[], numbers[]}` for what the block made removable, plus any of `selected` removable now. `numbers`
are picked chapters not downloaded (a listed number with no file, its download failing): `found.numbers` is those
every copy of which is then blocked, and the commit clears the ones given -- their `chapter_failures` entry and
everyone's `listing_progress` mark -- while that still holds, answering them as `cleared`. The listing row stays. `/preview` takes the same body,
runs the same block rolled back and answers `found`'s shape, each of `groups[]` as `{name, already: series | server
| null}`. An unknown series is 404; more than 200 blocked groups is 409 `too_many`.

**Failed chapters follow the series** (since v0.55.3). A failed chapter (one row of the ledger Health's
`chapter-failures` check reads) that is filed under a source its series no longer uses -- neither its main source nor
one it follows -- is filed under the series' main source, its attempts back to 0, its first failure (`firstAt`) and
its reason kept, its status `moved` (`failures.detail`'s `status`, worded *from a source the series no longer uses*):
when a main-source switch drops the old main (`POST /api/admin/series/:id/main-source`, a Replace run, Fix
everything), when a source is unfollowed (`DELETE /api/admin/series/:id/sources/:sourceId`) or retired, when Replace
drops a dead follower to make room, and once at the upgrade for the rows already left behind. A switch's
`series.main_source` audit line carries `failuresMoved`. Before, the rows stayed under the old source: Health listed
them there, Fix everything's failures step skipped a source failing at its pages, and its end called them chapters
no source can download. A `moved` row on a source that is rate-limited, in a cooldown or downloading at a raised
pace (`slowed`, below) waits as a 429's does: a source whose every row waits is `info`, and Fix everything says it
clears by itself, never `needsYou`.

**A site that keeps refusing is downloaded slowly, for hours** (since v0.55.3). A 429 raises the download pace level
of the source's rate key (one more per 429, up to four): one chapter at a time, and gaps doubled per level between
chapters and between pages. A level is held at least an hour after it changed, and comes off one step at a time only
after ten chapters in a row came down whole with no 429 at it; one nothing downloads from loses a step every three
days. A 429 is a rest every chapter on the key waits out, and a chapter running beside a refused one slows down with
it. Sources whose pages come from one image server share one rate key (Natomanga and Mangakakalot: two sites, one
image CDN), learned from the page addresses as chapters are fetched, except a proxy's (the extension engine's).
Health's `sources` row for such a source carries `slowed: true` and the detail `sources.paced` (*Downloading slowly:
the site asked for fewer requests*); one with nothing else to say is listed for it alone, `info`, in the `quiet` group,
with the state `slowed` (also a state of `GET /api/admin/sources/overview`). The slow archive waits on the hour after
a 429 (`waiting.why: 'pace'`), no longer on the level: past it, it goes on at its own pace, never faster than the
raised one. Cooldowns are as before, per source.

**Chapter numbering and the slow archive** (since v0.49.0). A new check, `numbering` (#116, *Chapter numbering*),
lists the series whose numbering has something to say, each item with `seriesId` and `sourceId` (the numbering
source, `sw:<id>` for an extension). Findings: a numbering change waiting for review — the detector's proposal
(`renumber`, `keep_numbers`), an admin's choice not applied yet, or a remap an extension setting queued
(`renumber`); a renumber whose journal is still open — being applied, or cut off by a restart, which the series'
next check finishes — with no action; and a series whose source the detector only suspects of giving different
posts one number (`renumber`, `keep_numbers`). As `info`: a series the detector numbered by posting order on its
own in the last 14 days (`keep_numbers`), and one an admin kept on its source's numbers against a strong verdict
(`renumber`). `renumber` is the plan, `GET /api/admin/series/:id/numbering`, then its `POST` with `confirm: true`;
`keep_numbers` is the `POST` with `mode: 'source'`, which renames nothing on a proposal and answers
`needs_confirm` with the plan back on a series already renumbered. The check is absent when no series has
anything to say about its numbering.

A gap the series' slow archive (#117) is going to fetch is the archive's. A gaps item whose every gap it is fetching
is `info`, with `outcome.why: 'archiving'` and no `fixed`; the nightly repair's gap step leaves alone a series whose
every gap it will fetch; and any gaps item with a gap the archive will fetch carries the caveat `{action: 'fill',
code: 'archiving'}`, because `fill` fetches those numbers at once, at the normal pace (at most 20 a press, from the
sources the series follows), instead of leaving them to the archive.

`GET /api/admin/sources` (admin) is every source's stored health, and since v0.49.0 adds, per source, `live`
(the last Test or daily check: `{at, by, state, stage, code, checks}`, or `null`), `failing` (the stages whose
failure is open, confirmed and not stale: `{stage, since, at, error, kind, by, streak}`; since v0.55.1 never a rate
limit, which is a cooldown) and `evidence` (the
same stage lines as Health), plus a top-level `testMs`. The public `status` it carries is unchanged: Admin →
Providers shows *Failing* by overlaying `failing` on it, while `GET /api/sources` stays one answer for every
account.

**Trigger a library scan** (admin scope)

```bash
curl -X POST -H "Authorization: Bearer $TOK" https://your-server/api/admin/library/scan
```

It answers the scan's counts `{series, books, ms, skipped}` and, since v0.49.0, stamps the Tasks panel's
*Library scan* line as `POST /api/refresh` does. `POST /api/refresh` (the admin home's *Scan library now*)
rescans at most once a minute server-wide — within a minute it answers `{scanned: false, reason:
'rate_limited'}` — and since v0.49.0 answers an admin `{scanned: true, libraries, series, books, ms, skipped}` in
owned mode. Anyone else gets `{scanned: true, libraries}`: the counts are the whole library's, libraries a member
cannot open included. Both refresh the stored Health summary the header reads (coalesced, at most once every
30 s).

Since v0.55.6 ([#150](https://github.com/AngeloSha/uchiyomi/discussions/150)) `POST /api/refresh` answers within 15
seconds (`REFRESH_FIRST_ANSWER_MS`), well under a proxy's own limit: a big library on a slow disk can scan for minutes,
and a proxy that gave up on the request read as *Scan failed* while the scan went on. A scan that takes longer goes on,
and the answer is `{scanned: true, running: true, since, libraries}`; one that fails answers `{scanned: false, reason:
'error'}`, with the server's `message` for an admin. `GET /api/refresh` follows it: `{running}` for anyone, and for an
admin also `now` (the server's clock), `progress` while one runs (`{startedAt, phase, done, total}`, the phase one of
`waiting` — for a renumber or *Rescan everything* to let it start — `walking`, `indexing` (folder `done` of `total`)
and `finishing`), `last` (the last completed scan's `{at, series, books, ms, skipped}`) and `failed` (`{at, message}`,
when the last scan failed outright). `POST /api/admin/library/scan` still answers when its scan ends.

## 18+ libraries and sources

A library whose `age_rating` is 18 or higher is left out of every **listing** endpoint by default: the home
rails, `POST /api/series/search`, genres, collections, favourites, updates, history, bookmarks, notes,
wrapped and the OPDS feeds. Add `?adult=1` to a request to include it. Admins are not exempt, because this is about what
appears unasked rather than about permission -- `max_age_rating` is the permission and is unrelated.

It is deliberately **not** applied to endpoints that resolve one id you already hold: the series page, its
chapter list, `GET /api/books/:id`, its pages, the offline manifest, next/previous, `PUT
/api/books/:id/progress`, `/opds/book/:id/file`, and (since v0.46.0) `POST /api/sources/fill/scan` and `POST
/api/sources/fetch` for the series they name all work whether or not the library is hidden. A filter that
refused to record what you read would lose data rather than tidy a screen; the last two used to answer 404 for a
hidden series, so "Find missing chapters" disappeared with the chip off.

**Since v0.46.0 an admin can widen what the same default hides** (Admin → Settings → 18+ filter): named
**genres** take a series off every listing as though it sat in an 18+ library -- matched case-blind against the
series' genres, or the admin's genre override when it has one, and a per-series *Always show* (`adultExempt` on
`PUT /api/admin/series/:id/meta`) lets one title through -- and named **sources** are treated like sources whose
extension declares `isNsfw`, below. The lists are read in SQL from `server_settings`, never interpolated, and they
reach every surface the default does: listings, OPDS, the Komga-compatible API, notification digests, and the
automatic source hunt, which never follows a named source onto a series that is not itself adult. They widen
what is hidden and never what is allowed: `max_age_rating` stays the only permission.
Since v0.50.0 a series rated 18+ itself (its own rating, or the admin's override) is hidden like one in an 18+
library, and *Always show* lets a title through all three rules — the library's rating, its own and its genres.
It is a shelf switch, not a permission: an account capped below the series' rating still cannot see it.

**Per-library rules (#535).** `adultLibraries` on `PATCH /api/admin/settings` (read back as `adult_libraries`) ticks whole
libraries: every series in one is hidden from listings as though the library were rated 18+, and `GET /api/libraries`
marks it `adult: true` (not to an account capped below 18, which is never offered the reveal). Unlike the rating it is
never a permission: `max_age_rating` does not read it, so a capped account still opens every series in a ticked library
by id. `adultGenreLibraries` (read back as `adult_genre_scopes`) narrows a genre on `adultGenres` to some libraries,
`{ "genre": ["library id", ...] }`: the genre then hides only series in those libraries, and marks no Discover search
result or AniList recommendation, which are in no library. A genre with no entry counts in every library, exactly as
before, so an existing list is unchanged by the upgrade. Both are read in SQL by the same predicate every listing uses
(`browsable()` in `bff/src/lib/visibility.ts`), so they reach the same surfaces as the genre list: listings, OPDS, the
Komga-compatible API, notification digests and the automatic banner rule. *Always show* lets a title through both.

**Since v0.42.0 the same default covers Discover's sources.** A source whose extension declares itself
adult (`isNsfw`) is a listing like any other, and hiding 18+ libraries while painting twelve adult
providers' covers on the browse screen was issue #64. The rule now reaches `GET /api/sources` (the provider
list), `GET /api/sources/search` for one named source, `GET /api/sources/search-all` (it is not even
**asked**, so no outbound request goes to it and nothing it answered for another account is read back),
`GET /api/sources/latest`, `GET /api/sources/popular` and `GET /api/sources/find` (naming a hidden source
in `?sources=` does not bring it back -- that parameter only narrows the fan-out). The three source routes
that resolve something you named are deliberately **exempt**, for the same reason the series page is:
`POST /api/sources/fill/scan`, `GET /api/sources/detail` and `POST /api/sources/add`. A series whose own
source is adult has to stay fillable and fetchable while the chip is off, or the filter would break the
library rather than tidy a screen.

A hidden source is **hidden, not refused**: `/search`, `/latest` and `/popular` answer `200 { "content":
[] }` -- the same answer a disabled source gives -- because the hide is a preference the same account can
turn off, while the age cap is a permission and still answers `403 forbidden` by id whatever `adult` says.

`GET /api/sources` also reports **`hiddenAdult`**: how many sources you may reach but are not being shown,
i.e. how many `?adult=1` would add back. It is 0 with `adult=1`, and 0 for an account capped below 18 --
those sources were already gone before the count was taken, and a capped account is not told the number.
Discover renders the *Show 18+* chip when `hiddenAdult` is above 0, when the reveal is already on, or when
the account holds an 18+ library, so an install with adult providers and no 18+ shelf still has a switch.

OPDS feeds cannot pass the parameter, so the preference lives on the OPDS token instead: `PATCH
/api/opds/token { "showAdult": true }` (also a switch under **Profile → Connections → External readers**). Off by
default, per credential rather than per account, because the phone and the e-reader are different audiences.
Chapter downloads and page streaming work either way; the age cap is a permission and is unaffected.

`GET /api/libraries` reports `adult: true` for such a library so a client can offer the reveal, and drops
any library rated above the caller's own `max_age_rating` entirely.
`GET /api/adult-filter` answers `{ configured: boolean }`: whether Admin → Settings → 18+ filter names any
genre or source, or (since v0.115.0) a series the viewer may open is rated 18+ on its own, so a client can offer the same
reveal on an install with no 18+ library. Only the flag, never
the lists, and always `false` for an account capped below 18.

The Komga-compatible API cannot pass the parameter either, so the same preference lives on the **API
token**: `POST /api/tokens { …, "showAdult": true }` (since v0.38.0; the *Include 18+ content* checkbox in
the mint dialog, off by default; `GET /api/tokens` rows carry `showAdult`). It decides whether 18+ libraries,
and the genres and sources an admin named, appear in `/api/v1/libraries` and the series listings for that token; `/api/v1/series/:id`, its chapters,
pages and progress resolve by id whatever it says, and the age cap is a permission and is unaffected. The
flag changes nothing on `/api/*` proper, where `?adult=1` remains the reveal.

## Notice chapters

Many sources post announcements for readers as a short chapter numbered after the latest with a fraction: 100.5.
An admin can hide them per series type. `PATCH /api/admin/settings {hideNoticeTypes: [...]}` takes any of
`manga`, `manhwa`, `manhua`, `webtoon`, `comic` and `unknown`, replaced whole. It is read back as
`hide_notice_types`, and an empty list (the default) is off. A single series overrides its type's switch with
`PATCH /api/admin/series/:id {hideNotices: true | false | null}`, where `null` follows the type. The answer
carries `hideNotices`, `hideNoticesEffective` and `hiddenNotices`: how many notice chapters that hides now, downloaded
or only listed.

Since v0.55.3 (#147) `PATCH /api/admin/settings {hideNoticeShortOnly: false}` changes the rule they hide by (*Only hide
short ones (3 pages or fewer)*, on by default, read back as `hideNoticeShortOnly`, and carried for admins on `GET
/api/series/:id` so a client can say which rule a series' switch hides by). Off, every chapter numbered with a fraction
is a notice, of the types and the series switched on -- real chapters a site split into parts included, whatever
their pages -- and neither the updater nor the slow archive downloads a fractional chapter of a series that hides
them. A file holding a range of chapters is never a notice either way. *What is a notice* below is the rule while it
is on.

A series' type is `seriesType` on `GET /api/series/:id` (`unknown` when nothing is known): the admin's override, else
the evidence's. Since v0.61.0 every viewer gets it -- the reader's *Pick the mode for each series* opens a manhwa or a
webtoon as a long strip and a manga page by page -- while `detectedType {type, from}`, naming the evidence, stays an
admin's. Most trusted first, the evidence is:

1. `genre`: a genre naming one origin. A genre list naming several (a site's whole genre menu) is no evidence,
   and neither is `Manga` alone, which many sites file everything under.
2. `source`: MangaDex's original language.
3. `anilist`: the country of origin.
4. `webtoon`: a Webtoon genre with nothing better.

`PUT /api/admin/series/:id/meta {seriesType}` overrides the type, and `null` goes back to automatic.

**What is a notice.** A chapter whose effective number (the admin's renumber when there is one) is not a whole
number, and whose page count is known and is 3 or fewer. A saved chapter's own counted pages decide; a chapter not
counted yet (a page count is stamped when somebody opens it, or by the nightly repair) goes by the most pages any
copy its sources list says it has. A longer one is a chapter in parts (78.1 … 78.9) and stays, and so does one
nobody knows the length of. A number only the sources list is judged by what they say. A file holding a range of
chapters (`numberEnd`, `Chapter 12.5-13.cbz`) is never a notice, however few its pages, unless an admin's number
(Edit number & title) makes it one chapter.

For a series that hides them, every notice is left out of everything:

- **Chapter reads:** the chapter list, `GET /api/books/:id` (404), next and previous, pages, the offline manifest,
  Continue Reading, Updates, history and bookmarks.
- **Counts:** `booksCount` and the unread, read and new counts.
- **Listings:** the series page's missing-chapter rows, groups and versions.
- **External surfaces:** OPDS, the Komga-compatible API and the tracker push.
- **Downloads:** the updater, the slow archive and `source_missing`. Neither the updater nor the slow archive
  downloads one its sources list as that short; a fractional chapter they say nothing about is fetched like any
  chapter, and hidden once it is counted.

Nothing is deleted, and the listing keeps every number. Turning a switch off applies on the next request, and
the next check downloads what it no longer hides.

## Translated pages

Since v0.85.0, opt-in. Nothing here runs until an admin downloads the translation engine and turns *Translate pages*
on (Admin → Settings). The engine runs on the server itself, and pages never leave it.

- **Admin.** `GET /api/admin/translate` is the engine and the switch: `enabled`, `state` (`unsupported`, `missing`,
  `downloading` with `done` of `total` bytes, `ready`, `failed` with `error`), `pick` (the model size Download would
  choose here: `large` with 28 GB of memory or more, else `small`), `need` and `free` (bytes). `POST
  /api/admin/translate/download` `{size?}` starts the download in the background; `PUT /api/admin/translate
  {enabled}` is the switch; `DELETE /api/admin/translate` removes the engine's files.
- **Reading.** `GET /api/translate` answers `{available}`: whether the reader offers the switch. `POST
  /api/books/:id/translations {lang, from}` asks for a chapter's pages from `from` on, in the reader's language;
  the newest request goes first, one page at a time. `GET /api/books/:id/translations?lang=` answers `{available,
  problem, pages, failed, pending}`, where `pages` maps each translated page to its stamp. Both are **404** for a
  chapter the account cannot open; the POST is **409** `translate_off` while the feature is off.
- **Translate ahead** (#519). `POST /api/series/:id/translations {lang, books, text?}` queues up to 25 chapters of the
  series (book ids, in the order to translate them) behind every reader's request, into the same stored translations
  the reader reads. Only pages not translated yet are queued; the answer counts `queued`, `already` (nothing left to
  translate), `skipped` (not this series', or not visible) and `full` (over the server's 60 waiting chapters; **429**
  `queue_full` when none fit). `GET /api/series/:id/translations?lang=` answers `{available, problem, chapters}`, each
  chapter still waiting with `pages`, `done`, `waiting` and `mine`. `DELETE /api/series/:id/translations?lang=`
  cancels the account's own (an admin's: everyone's) and answers `cancelled`; the page in work is finished.
- **Also translate text outside speech bubbles** (#519, opt-in). `text=all` on the routes above (a query parameter on
  GET and DELETE, a body field on POST), and `tx=all` on the picture, reads pages with fainter text kept, captions
  and contents pages translated and short text outside bubbles set too. Those translations are stored apart from the
  default ones, so neither mode is ever served the other's page.
- **The pictures.** `GET /img/lib/books/:id/page/:n?tl=<lang>&tv=<stamp>` (and `/img/books/...`) is the page drawn in
  that language, cached like any page. A page that is not translated yet is the original with `Cache-Control:
  no-store`.

## Rate limiting

The API isn't rate-limited for authenticated users, but for the two Test routes that ask someone else's service
(`POST /api/trackers/:provider/test` six per account per minute, since v0.61.0; a notification target's Test five);
the limits are on getting in. `POST /auth/login` takes
ten attempts per address per five minutes, `POST /api/setup` and `POST /auth/register` five per ten minutes,
and the Komga-compatible routes count failed credentials on the login budget — ten per address per five
minutes, then **429** `too_many_requests` `{message}` with `Retry-After` for every further request from that
address that presents a credential, until the window ends; requests with no credential, cookie-only
requests and valid keys are not counted. The *sources* the server fetches from are limited too: endpoints
that reach out to a manga site (`/api/sources/*`, `/api/admin/update`) queue behind a per-source limiter, so
a burst of requests will be slow rather than refused. Don't poll them in a tight loop.

## Full route list

Grouped by the module that serves them. Anything under `/api/admin/` needs an admin account **and** the
`admin` scope.

### Health
```
GET    /livez                     GET    /healthz
```
The two unauthenticated routes. Both answer before login exists, and they mean different things:

- **`/livez`** answers `{"ok":true}` unconditionally — is the process alive. This is what the container
  healthcheck polls, so that a database blip does not mark the whole app unhealthy.
- **`/healthz`** runs `SELECT 1` and returns **503** when Postgres is unreachable — should traffic be sent
  here. This is the one for a load balancer or an uptime monitor that should page you.

Point a reverse proxy's own health check at `/livez` if you want it to keep serving the shell during a
database outage, and at `/healthz` if you want it to take the app out of rotation instead.

### Authentication and setup
```
GET    /api/setup/status          POST   /api/setup
GET    /auth/config               POST   /auth/login
POST   /auth/mobile/authorize     POST   /auth/mobile/exchange
GET    /auth/passkeys                     POST   /auth/passkeys/remove
POST   /auth/passkeys/register/options    POST   /auth/passkeys/register/verify
GET    /auth/passkeys/mobile              POST   /auth/passkeys/mobile/start
POST   /auth/passkeys/mobile/check        POST   /auth/passkeys/mobile/finish
POST   /auth/passkeys/login/options       POST   /auth/passkeys/login/verify
POST   /auth/passkeys/login/code
POST   /auth/register             POST   /auth/refresh
POST   /auth/logout               POST   /auth/logout-all
GET    /auth/me                   POST   /auth/password
GET    /auth/sessions             DELETE /auth/sessions/:id
POST   /auth/totp/setup           POST   /auth/totp/enable
POST   /auth/totp/disable
GET    /auth/oidc/start             GET    /auth/oidc/callback
GET    /auth/oidc/link
GET    /auth/profiles             POST   /auth/switch
GET    /auth/ring                 POST   /auth/resume
GET    /auth/pick                 POST   /auth/profile-login
POST   /auth/leave
```

**Passkeys.** When `GET /auth/config` returns `passkeyOrigin`, offer WebAuthn only in a supported browser
at that exact HTTPS origin. The server checks the Origin header on every passkey POST. Each options
response includes a five-minute challenge bound to a Secure, HttpOnly cookie. Keep cookies across requests.
These routes are absent on Desktop, in SSO-only mode (including rescue) and without a suitable HTTPS origin.

- For username-free sign-in, POST `{}` to `/auth/passkeys/login/options`. Use the returned request options
  with SimpleWebAuthn and send `{response}` to `/auth/passkeys/login/verify`. A successful sign-in returns the
  same body and cookies as password sign-in. A **401** `totp_required` sets a three-minute pending cookie.
  Send `{code}` to `/auth/passkeys/login/code` with an authenticator or recovery code. Retry `totp_invalid`
  within the original window. Start over on `invalid_credentials`. Both steps accept `deviceId`, `deviceName`
  and `remember` on the request that completes sign-in.
- Management requires a password-enabled account, browser access JWT and matching live browser session.
  GET `/auth/passkeys` lists each key's removal ID, name, creation and last use. POST `{password, code?}`
  to `/auth/passkeys/register/options`, create a discoverable credential with the returned options and send
  `{name, response}` to `/auth/passkeys/register/verify`. If a concurrent refresh rotated the same session's
  cookie and verification returned **403** `credential_required`, retry once with the same device response.
  That refusal precedes challenge consumption. POST `{id, password, code?}` to `/auth/passkeys/remove` to
  revoke one. The code is required when two-factor authentication is on.
- Each POST allows ten attempts per address in five minutes, except login options (60 for AutoFill).
  Both registration and authentication require user verification. Passkey sessions can approve a mobile sign-in.

**Managing passkeys from a reader.** A server advertising `mobilePasskey: true` supports hosted enrollment.
Each API call needs the caller's access JWT and matching live refresh cookie. The reader and the browser keep
their own sessions throughout.

1. The reader calls `GET /auth/passkeys/mobile` when opening Account and after a confirmed change.
   Eligible sessions receive `{eligible: true, passkeys}`. Each entry contains `name`, `createdAt`,
   `lastUsedAt` and a `removeId` for the signed-in account and configured RP ID. Earlier servers can omit
   the ID or the list. POST `{}` for Add or `{removeId}` for Remove to `/auth/passkeys/mobile/start`.
   The returned `request` is bound to the action and selected key. It expires after ten minutes or with
   the issuing mobile session, whichever comes first.
   On returning to the foreground, the reader retries a failed list GET up to twice for network errors,
   HTTP 408 or 5xx responses. It keeps a previous list read-only if the outage continues.
   List, start, check and finish wait for an ongoing session refresh. If a concurrent refresh rotated
   the same account's cookie, these calls can retry a **403** `credential_required` once. A refusal
   alone never triggers a refresh.
2. The app opens `/mobile-passkey/#state=…&request=…` at the selected HTTPS origin. The browser signs in if
   needed and posts `{request}` to `/auth/passkeys/mobile/check`. On **403** `wrong_account`, ask the user to
   sign in with the matching account in the browser. The request cannot sign anyone in.
3. For `{ok: true}`, add `mobileRequest: request` to the normal registration options request. For
   `{ok: true, remove}`, show the name and dates from `remove`. On confirmation, POST
   `{id: remove.id, mobileRequest: request, password, code?}` to `/auth/passkeys/remove`.
   Both actions require a password and any second factor. The server rechecks the original reader session
   and records completion in the same transaction as the change. On **400** `invalid_request`, start over
   from the app.
4. The fixed `com.uchiyomi.reader:/mobile-passkey` callback carries only `state`, `iss` and `result`.
   After the sheet closes, the original reader posts `{request}` to `/auth/passkeys/mobile/finish` once,
   including on cancellation. This cancels unfinished requests. A successful callback must match the
   requested action and the server result, `{added: true}` or `{removed: true}`.

**Reader bridge for passkeys.** The same Account controls work in a browser and in a compatible reader.
At document start, the reader exposes `window.uchiyomiNative` with `protocolVersion: 2`, `platform`
(`ios` or `android`), its exact HTTPS `serverOrigin` and `passkeyEnrollment: { version: 1 }`.
The origin must match the server's `passkeyOrigin`. Offer **Remove** only when the reader also advertises
`passkeyManagement: { version: 1 }` and the server supplies a `removeId`. The same contract works across
readers independently of their cache and navigation features.

- Bind a trusted tap on `button[data-uchiyomi-add-passkey]` or `button[data-uchiyomi-remove-passkey]` to
  that button, action, active Account document, account and server. Accept one bubbling
  `uchiyomi:passkey-start` from that button within 30 seconds.
  Read only its opaque `data-passkey-request` (43 base64url characters). The reader generates its own
  state and builds the fixed HTTPS URL above. Never accept a destination URL from the page.
- Dispatch `uchiyomi:passkey-open` on the same button when presenting the system browser. After checking
  the fixed callback, state, issuer and action, dispatch `uchiyomi:passkey-result` with `detail` set to
  `added`, `removed`, `cancelled` or `failed`. Report dismissal as cancellation.
- Retire the sheet if the button or request marker disappears, or if the document, account or server
  changes. Discard stale results. The bridge never passes a password, session or sign-in code.

When `GET /auth/config` advertises `mobileSignIn: true`, the iOS app can open the server's
`/mobile-sign-in/` page. After the user confirms the account, the page posts its state and S256
code challenge to `/auth/mobile/authorize` with the signed-in browser session. The app has
90 seconds to redeem the single-use code at `/auth/mobile/exchange` with the original verifier.
A successful exchange returns HTTP 204 and sets the app's own session cookies.

**SSO-only mode** (since v0.63.0, `AUTH_MODE=oidc-only`): `/api/setup`, `/auth/login`, `/auth/register`,
`/auth/password` and `/auth/totp/*` are not registered at all (**404**), `GET /api/setup/status` answers
`{needsSetup: false}`, and `GET /auth/config` says `mode: 'oidc-only'`. `POST /api/admin/users`, and a
`PATCH /api/admin/users/:id` that sets a password, are **403** `sso_only`. `GET /auth/oidc/link` links the account
signed in on that browser to an identity at the provider. The whole mode is under
[Single sign-on (OIDC)](#single-sign-on-oidc), below.

**Signing up** (the form since v0.61.0). `POST /auth/register` `{username, password, displayName?, deviceId?,
deviceName?, offerPasskey?}` works only while **Admin → Settings → Server → Open registration** is on — `GET /auth/config` says so as
`allowRegistration`, which the sign-in screen reads to offer *Create an account*, and which is always false on
Uchiyomi Desktop — and is otherwise **403** `registration_disabled`. It makes a member (role `user`), with the
new-member defaults (`newMemberDefaults` under [Admin](#admin)), and signs them in exactly as `/auth/login` does: the same body, cookies and session, named by `deviceId`/`deviceName` like a sign-in's.
A name that differs from an existing one only in case is taken (**409** `username_taken`, as is the name itself),
and two sign-ups racing for one name end in one account and a 409, never a 500. **400** is `bad_request` (a name
outside letters, numbers, `.`, `_`, `-`, 2–64 long) or `weak_password`.

At the configured `passkeyOrigin`, a WebAuthn-capable browser can send `offerPasskey: true` to request an
optional `passkeyOptions` field alongside the new session. These are the same creation options and five-minute
cookie as `/auth/passkeys/register/options`. If the user chooses to enroll, complete `/auth/passkeys/register/verify`
in that session. No second password submission is needed. A missing, declined or expired offer leaves the account
signed in. Use the usual password confirmation for any later enrollment.

**Two-factor enrolment is one way.** `POST /auth/totp/setup` writes a *pending* secret and answers
`{secret, otpauth, qr}`; nothing is enforced until `POST /auth/totp/enable` `{code, password}` confirms a code from
the app with the account's password (asked for since v0.77.1; **401** `wrong_password`, **400** `totp_invalid` for the
code) and answers the recovery codes once. While two-factor is already on, setup is **409**
`{error: 'totp_enabled', message}` and the row is not touched (since v0.39.0): the secret in the row is
the one the authenticator holds, and rotating it from a stale *Set up 2FA* button left the flag on and the
app's codes wrong. `POST /auth/totp/disable` `{password}` is the way back (**401** `wrong_password`), and
setup works again after it. A code is good once (since v0.77.1): after one is accepted, by enable or at sign-in, only a
code for a later 30-second step is. The sign-in body's `code` is a code from the app or a recovery code
(`xxxxx-xxxxx-xxxxx-xxxxx`, with or without its dashes, since v0.77.1), each recovery code once.

**The account lock.** Five failures in a row lock an account for 15 minutes: a wrong password or a wrong second-step
code at `/auth/login`, and since v0.77.1 a wrong current password at `/auth/password`, `/auth/totp/enable` and
`/auth/totp/disable`. A success clears the count. While the lock lasts these answer **423** `locked` without checking
anything, and the first failure after it runs out counts as one. The four routes also take at most 10 requests in 5
minutes from one address (**429**), as `/auth/login` always has.

### Library and reading
```
GET    /api/home                  GET    /api/featured
GET    /api/foryou                GET    /api/trending
GET    /api/random                GET    /api/genres
GET    /api/genres/overview       GET    /api/libraries
GET    /api/library/sources       GET    /api/adult-filter
GET    /api/updates               POST   /api/updates/seen
GET    /api/updates/expected
POST   /api/refresh               GET    /api/refresh
GET    /api/series/:id            GET    /api/series/:id/books
GET    /api/series/:id/similar    GET    /api/series/:id/color
GET    /api/series/:id/related    GET    /api/series/:id/other-titles
POST   /api/series/search         GET    /api/leaderboard
GET    /api/books/:id             POST   /api/books/:id/refetch
GET    /api/books/:id/pages
GET    /api/books/:id/next        PUT    /api/books/:id/progress
PUT    /api/books/:id/pages/:n/junk
PUT    /api/books/:id/pages/:n/spread
GET    /api/admin/books/:id/page-cleanup
POST   /api/admin/books/:id/page-cleanup
GET    /api/admin/books/:id/page-rules
PUT    /api/admin/books/:id/page-rules
GET    /api/offline/plan             GET    /api/series/:id/listing
GET    /api/series/:id/groups        GET    /api/series/:id/versions
GET    /api/series/:id/gaps
POST   /api/series/:id/listing-progress
DELETE /api/series/:id/listing-progress
GET    /api/translate             GET    /api/books/:id/translations
POST   /api/books/:id/translations
GET    /api/series/:id/translations  POST   /api/series/:id/translations
DELETE /api/series/:id/translations
```

**Related works and More like this** (since v0.61.0). `GET /api/series/:id/related` answers `{lookups, content:
[{relation, series?, outside?}]}`: what AniList relates the series to -- `relation` is `SEQUEL`, `PREQUEL`, `PARENT` (the
main story), `SIDE_STORY`, `SPIN_OFF` or `ALTERNATIVE`, in that order. A work the server holds is `series` (enriched like
every rail) when the caller may list it, and is left out, never named, when they may not; one it does not hold is
`outside: {anilistId, title, cover, format, status, score}`, unless it is 18+ for the caller. `lookups` is false, with
nothing else, for a series whose library has its AniList lookups off or that has no checked AniList link. `GET
/api/series/:id/similar` now leads with the library series AniList's readers recommend after this one, then the genre
matches, eighteen in all. Both read a copy the server keeps (`anilist_related`, keyed by AniList id), refreshed in the
background in the same six-hourly round as the outside ratings: missing entries first, then the most recently read, ten
per request, a row asked again after a week -- never for a library whose AniList lookups are off, and never when a page
opens.

**Titles on AniList.** `GET /api/series/:id/other-titles` answers `{titles: {english, romaji, native} | null}`, the
three titles of the AniList entry the series is linked to (each `null` when AniList has none). `titles` is `null` for
a series with no checked AniList link, in a library whose AniList lookups are off, or whose entry has no names. The
answer is kept (`series_other_titles`) and asked again after a month, or after a day when it was empty; a request asks
AniList only then, and AniList being busy or down answers with what is kept. A series this account may not open is a
`404`.

**Filtering the library by source** (since v0.49.2; the filters are @TIGamingTV's, PR #124). On the owned
backend, `POST /api/series/search` accepts two more conditions: `mainSource` (the source a series was added from,
by id) and `anySource` (that, or a source it follows as a fallback). Both take `is` / `isNot`, and a source whose
extension is gone still filters. Since v0.55.1 (#149) a third, `hasMainSource`, in Komga's boolean shape
(`{operator: isTrue|isFalse}`, no value): `isFalse` is the series with no main source at all -- folders added by hand,
and anything never matched to a site -- whatever sources they follow. Any other operator is 400 `unsupported_filter`.
Since v0.100.0 ([#338](https://github.com/AngeloSha/uchiyomi/issues/338)) `authorName` (`is` / `isNot`, a name of up to
200 characters, owned backend; Komga is asked `author` with `{name}`) lists the series whose author line names the same
person: a whole name, never a fragment, in any spelling the name gives -- itself and each name in its brackets, compared
by letters and digits in any case, so `Chugong (추공)` finds `추공` and `CHUGONG` but `Oh` is not inside `John Oh`. The
line is the one the series page shows (an admin's edit, else the series' own, else the details the server filled in).
`author`, Komga's fragment match, is unchanged. A search's `query` matches the author line as well as the title.
`GET /api/library/sources` answers `{content, none}`: `content` lists `{id, name, main, any, installed}` for every
source the viewer's library comes from, busiest first -- `main` counts the series added from it, `any` the series
that read from it at all -- and `none` (since v0.55.1) counts the series with no main source, what `hasMainSource:
isFalse` returns. Both are counted over what the viewer may list, so the numbers match the filtered grid; on a Komga
backend `content` is empty and `none` 0. `name` is the one Health uses: the loaded source's, else the name the
extension engine gave it, else the id; `installed` is false while a source is not loaded (its extension gone or
switched off, or the engine down).

**Language editions of one work** (since v0.52.0, #72). Blue Lock in English and in Spanish are two series —
each with its own folder, chapters, sources and reading progress — linked as editions of one work. Every series
DTO carries `lang` (the BCP-47 code it is in: its own, else its main source's declared language, else the
server's unstated language, English by default; also `metadata.language`), `workId` (or null), and from the list
routes `edition: {langs} | null`, the work's languages the caller may browse. `GET /api/series/:id` carries
`edition: {workId, editions: [{seriesId, lang, title, booksCount, current, lastRead}]} | null` instead, the
editions the caller may open, oldest first; admins also get `langStated` and `langAuto` (what "Automatic"
means). `POST /api/series/search {collapseEditions: true}` (the Library grid) answers one series per work — the
edition the caller read last, else the oldest — and counts works in `totalElements`. An edition is added with
`POST /api/sources/add {edition: {of, lang?, ofLang?}}` into its own folder, `<source>/<title> (<LANG>)`; `GET
/api/sources/edition-candidates ?seriesId=` lists the languages the sources offer and, with `&lang=`, searches
them for the work. Discover's `inLibrary` now means held in that source's language, with `libraryLangs` beside
it, and a `duplicate` from a source in a new language carries the offer `edition: {of, heldLangs, lang}`. Admins
link two series already here with `POST /api/admin/series/:id/editions {with, lang?, withLang?}` (Health's "Link
as editions" on a duplicate pair in two languages), unlink with `DELETE /api/admin/series/:id/edition`, and
state a series' language with `PATCH /api/admin/series/:id {lang}`. The age rating set in Edit details is the
work's, a merge inside one work is refused (`same_work`), and a work left with one edition — by an unlink, a
merge or a forget — dissolves. The Komga-compatible API and OPDS keep every edition a series of its own and
title it with its code, "Blue Lock (ES-419)", while a sibling is in the caller's sight; a tracker push never
goes below what another series on the same tracker entry has sent. Since v0.55.0 `POST /api/admin/series/:id/merge`
carries the absorbed series' main source to the survivor as a source it follows, when that source still works, is in
the survivor's language and fits under the follower cap (`carried` names it, or is null). Since v0.57.0 it keeps a
chapter both series had once — a number each held exactly once; the survivor's copy stays unless it has placeholder
pages and the other is whole — moving what was read of the other copy onto it and taking that copy off the list: its
file is deleted from the download folder, or left on disk and set aside where the server does not delete. A
bookmarked copy stays. The answer's `duplicates` counts the copies removed and `keptBoth` the numbers still held twice
(audit `series.extra_copies`). The merges made before v0.57.0 are cleaned the same way once, a few minutes after the
first boot of v0.57.0 (audited `series.extra_copies` with `via: 'merge_leftovers'`).

**Mark caught up** (since v0.52.0, from discussion #72). `PATCH /api/admin/series/:id {chapterFloor:
'caught_up'}` floors a series just above the newest chapter its sources list or the library holds, as a
"Nothing yet" add does: the back catalogue is not fetched, every later release is. The answer's
`chapterFloor: {floor, previous}` is the Undo: `{chapterFloor: previous}` (a number, or null) puts the old floor
back.

**Where things are on disk** (since v0.52.0, #136, admins only). `GET /api/series/:id` carries `paths`, the
series' folder as full paths on the server — one per root its chapters are under — and each chapter of `GET
/api/series/:id/books` its file's `path`.

**Where a series and its chapters came from.** `GET /api/series/:id` carries `sources`, primary first, then
any source the series has been followed on (`POST /api/admin/series/:id/sources`, below); each entry is
`{sourceId, name, sourceSeriesId, primary, checkedAt, chapters, registered, auto}`, where `registered` says
whether that adapter is loaded right now and `auto` whether the add-time auto-follow chose it rather than a
person (always `false` for the primary; a person confirming the same source through a plan turns it
`false`). Admins additionally get `scanlatorPrefs`: the series' own release
preferences, or `null` when it has none and the server-wide ones apply; and `sourcePrefs`, the series' own
source order `{priority}` (below), or `null` when the server-wide order applies.

**Which way a series reads** (since v0.48.0). `metadata.readingDirection` is one of Komga's four —
`LEFT_TO_RIGHT`, `RIGHT_TO_LEFT`, `VERTICAL`, `WEBTOON` — and was `WEBTOON` for every series before. It is now the
admin's override (`readingDirection` on `PUT /api/admin/series/:id/meta`, echoed as `overrides.readingDirection`)
if there is one, else what the evidence said, else still `WEBTOON`. The evidence, most trusted first: the first
chapter's `ComicInfo.xml` saying `<Manga>YesAndRightToLeft</Manga>` (read by every scan); the followed source —
MangaDex's original language, Japanese → `RIGHT_TO_LEFT`, Korean and Chinese → `WEBTOON`, read when a series is
added and by the repair's `directions` step; and AniList's country of origin by the same rule, from the match that
finds the art and from a tracker link. A weaker signal never replaces a stronger one. Admins also get
`detectedDirection: {direction, from} | null`, what the evidence alone says. The same value reaches the reader's
*Series default* direction, the offline download manifest and the Komga-compatible API.

Every chapter object (this route's
`books`, `GET /api/books/:id`, `next`, the home shelves) carries `scanlator` — the group that released the
file on disk, as the source showed it, a joint release reading `"A & B"` — and `sourceId`, the adapter it was
downloaded from. Both are `null` for a chapter the scanner found rather than the downloader wrote, which
includes everything downloaded before v0.31.0. The same group name is written into the file's
`ComicInfo.xml` as `<Translator>`.

Two more flags on every chapter object since v0.32.0: `owned` — the file lives in the download directory,
so it is one this server fetched and could fetch again (the only chapters the delete and re-fetch actions
below will touch) — and `pruned` — the file was deleted by the read-chapter cleanup or by an admin, and the
row is a tombstone: reading progress is still attached, but there are no pages behind it. A pruned chapter
is listed by `GET /api/series/:id/books` (with the flag) and skipped everywhere a chapter is *served*:
`next`, Continue reading, the OPDS feed, the offline plan; its download manifest answers **410** `pruned`.
Since v0.55.4 it also carries `prunedReason`; in v0.55.8 its complete shape is
`'deleted' | 'missing' | 'rescan_missing' | null` — why the file is gone, null while it has one. `'deleted'` is a
deliberate *Delete files*, chapter delete or bulk cleanup; `'missing'` is *Verify chapter files* finding no file
behind a downloaded row; `'rescan_missing'` is *Rescan everything* finding a read-library entry absent. A null reason
on a tombstone is the read-chapter cleanup or a legacy deliberate mark. Missing evidence is not presented as a
deliberate deletion and is eligible for automatic recovery; a deliberate tombstone remains held until somebody asks
to restore it. A v0.55.8 migration conservatively changes ambiguous legacy, unowned `'deleted'` rows to
`'rescan_missing'` unless an audit row proves a deliberate deletion.

Since v0.40.0 every chapter object also carries `missingPages: number[] | null`: 1-based indices whose
images are repair placeholders in a partial chapter. `GET /api/books/:id/pages` keeps those entries in
place and adds `missing: true`; a page may be both `missing` and `junk`, and a reader must not hide the
missing placeholder. `GET /api/books/:id/download-manifest` copies the same optional `missing: true` onto
each affected entry in `pages`, so offline readers preserve the evidence. A complete chapter has
`missingPages: null` and no page-level `missing` keys.

**Reversible page cleanup (#354).** The four `/api/admin/books/:id/page-cleanup` and `page-rules` operations above
require an admin account and admin token scope, with the same chapter visibility gate as reading. Cleanup GET
returns `{revision, contentVersion, pages, retainedBytes, unusedRetainedBytes, unusedRetainedImages}`; each page has
`number`, `name`, `bytes`, `gif`, `removed` and `restorable`. `revision` is an opaque SHA256 over the archive digest and
cleanup state. POST accepts `{action, pages, revision, confirm:true}`, where `action` is `remove`, `restore`, `purge`
or `purge-unused`. Use one to 500 page numbers, or an empty `pages` array for `purge-unused`.

Removal replaces only the selected image bytes with small placeholders under the original ZIP entry names;
numbered positions, progress, bookmarks and manual spread marks stay fixed. Originals are retained, deduplicated
and verified under `CONFIG_DIR/page-trash`, and a durable journal precedes each atomic file replacement. `purge`
explicitly makes selected removed originals unavailable before unlinking any blob no remaining restorable slot
needs. `purge-unused` clears originals left after restoration or interrupted operations. No automatic expiry runs;
neither action deletes a separate backup or a device's saved copy. Storage counts include all retained blobs,
including originals already restored. The editor refuses unsupported formats, partial chapters, unsafe ZIPs,
archives beyond 128 MiB compressed/decoded or 2,000 entries, busy writers and stale previews.

Page lists and download manifests carry `removed:true` plus `restorable` for removed slots. A copied cleanup CBZ
can retain those slot labels through its bounded embedded manifest, but another installation cannot restore it
without the original server's trash/journal. An externally changed/refetched archive refuses restoration. All
owned page lists/manifests carry an opaque `contentVersion`; append it as `cv` to page-image URLs, including `w` and
`fit` variants. An old version URL answers **409** instead of receiving different bytes during an offline download.
Clients must restart that download and discard partial blobs. Existing completed offline copies keep their bytes.

Rules GET previews the current chapter's `.gif` page names, source/series rules and affected scope's chapter count.
PUT accepts `{scope:'source'|'series', skipGif:boolean|null, confirm:true}`. Absent rules are disabled, a series rule
overrides its source rule (including explicit false), and null removes that scoped rule. Matching uses the
downloaded book's own stable `source_id`, never its series' current primary source. Rules skip on existing/future
reads without editing files, and explicit `PUT .../pages/:n/junk {junk:false}` rescue always wins.

Since v0.77.0 `GET /api/books/:id/pages?spreads=1` (#229, what the reader asks with *Join split double pages* on) adds
`join: 'rtl' | 'ltr'` to a page that is, with the page after it, one double-page spread the source served as two files,
and says which side that next page sits on (`rtl`: on its left, as a right-to-left book runs). The request never
measures anything: the answer is the chapter's own (`lib_books.spreads`), found in the background, one chapter at a
time, the first time a reader asks. The response header `x-spreads` says `done` (looked at; any joins are on the
pages), `pending` (queued just now, ask again shortly) or `none` (nothing to look at: fewer than two pages, a deleted
file, a Komga-backed library). Without the parameter the list is exactly what it was, and nothing is queued. The
download manifest's `pages` carry the same `join` once one has been found; a download never queues a look.

Since v0.55.2 every chapter object carries `numberEnd: number | null`: the last chapter of a file that holds
several, read from a name like `Batman 01-07 (1987).cbz` (USAGE, *How a chapter's number is read*), null for one
chapter. `number` and `metadata.numberSort` stay the start, 1 there, which is where the book sorts, and
`metadata.number` says the whole range, `"1–7"`. An admin's number (`PUT /api/admin/books/:id/meta`) gives the file
that one number and `numberEnd: null`. Every number from the start to the end counts as held: no gap, ghost or
fetch is offered inside it, and finishing the file tells the trackers its end. The download manifest's `number` is
the same display string.

**Restore one deliberate tombstone by book id (v0.55.8).** A tombstone keeps its original `id`, `number`,
`numberEnd`, title and the caller's `readProgress`; duplicate chapter numbers and ranges therefore remain distinct.
`POST /api/books/:id/refetch` is the member-authorized restore used by a deleted ghost. It accepts no body and derives
everything from the row's stable book id -- its series, number and canonical download-root path -- and the listing. A
client cannot supply or redirect any of them. The row must be visible to this account and deliberate rather than
`missing`/`rescan_missing`. Since [#437](https://github.com/AngeloSha/uchiyomi/issues/437) the copy is the one
`POST /api/sources/fetch` takes for that number: the listing is refreshed first, and the release rules choose from the
sources the series follows *now*, so a chapter deleted after the series moved to another source comes back from that
one. That copy is not pinned: one that fails is taken from another followed source, as any Fetch's is. Only when no
followed source lists the number is the copy stored on the row (its source and source-chapter id) asked: that source
need not still be followed, but its adapter must still be installed, enabled, outside cooldown and inside the account's
age limit, and the copy is pinned -- an explicit restore may override the blocklist but never falls back to another
copy, and a change of the row's stored identity or canonical path while the job waits refuses it. The standard
download job answer is `{ok, started, folder, total}`; **404** deliberately covers an unknown/inaccessible id;
**403** `forbidden` when the copy a Fetch would take is on a source outside the age limit. Every **409** carries a
`message` that says why and what to do: `busy` while another writer owns the folder, or `not_refetchable` with a
`reason` -- `not_deleted`, `already_here`, `not_in_place` (a manual file, range or unsafe path), `renumber_pending`,
`posting_order`, `hidden`, the Fetch's own `blocked_group`, `other_language`, `source_unavailable` or `cooldown`,
`not_listed` (nothing the series follows lists the number and the stored copy cannot be asked) or `not_writable`
(with `fix`). The route's own sentences carry `messageSaid` too, their code for the reader's language. Progress
remains on the same book id when it lands.

**Chapters the sources have that you don't.** `GET /api/series/:id/listing` answers
`{checkedAt, content: [Ghost]}`: every chapter number the series' sources listed at the last check (the
sweep, or **Check now**) that this server has no row for, each with the reason —
`Ghost = {number, title, publishedAt, scanlator, groups, sourceId, sourceName, why, attempts?, reason?,
waitingFor?, waitDaysLeft?, read?}`, `why` one of `missing` (not fetched yet), `held` (waiting for a preferred
group under the release preferences), `failed` (the sweep gave up after the retry cap; `attempts` says how
many tries), `blocked` (only blocked groups have released it), `floor` (below the series' Latest-N floor),
`covered` (since v0.50.0: another site's split of a chapter this server holds — a number not on disk, at a whole
number the disk holds a file at, from a source none of those files came from — or, with nothing of that chapter on
disk yet, a part listed only by sources other than the first-ranked one that lists the chapter; the sweep never
fetches it and it is not counted in `source_missing`, but `POST /api/sources/fetch` still takes it).
A `held` ghost also carries `waitingFor` (since v0.34.0) — the effective first-choice group it is being
held for, the series' own priority over the global one, minus anything blocked — and `waitDaysLeft`, the
whole days until the patience window closes, counted as the sweep counts it: from the oldest hosted copy
that is not from a blocked group, under today's preferences (so it can read 0 on a row the last sweep held
before a preference change; both are absent when no priority group survives the blocklist). The listing is read from what the updater
persisted, never from the sources on a page open, so `checkedAt` is how old the answer is; a source that
failed to answer leaves the previous listing standing. `reason`, the downloader's last error text, is
present for admins only. A tombstone is a row, so it is never a ghost. Since v0.43.0 a chapter matches its
listing number by its *override-aware* number (an admin's correction wins over the filename), so a chapter
renumbered from 0 to 105 is no longer also a ghost at 105; and `read: true` is present on a ghost the caller
marked read (below) — absent, never `false`, for everyone else.

**The chapters a series is missing** (since v0.74.0, #236). `GET /api/series/:id/gaps` answers `{gaps: [{lo, hi}]}`,
lowest first: the runs of whole numbers between the chapters the series holds, by the Health page's *Chapter gaps* rule --
every number a range file holds counts as held, and so do a chapter deleted on purpose (the cleanup, *Delete files*) and a
post its source deleted under posting-order numbering; an impossible number is left out; holes below a Latest-N start are
included -- less the runs an admin ignored on that card. The reader names the runs between the chapter it leaves and the
next one ("Chapters 44–99 are missing here"). **404** for a series the caller cannot open.

**Marking chapters you don't have read** (since v0.43.0). `POST /api/series/:id/listing-progress {numbers}`
marks chapter numbers read for the caller, and `DELETE` on the same path with the same body marks them unread
(1–500 numbers, each 0–1,000,000; **400** otherwise, **404** for a series the caller cannot open). Each number
is resolved in one pass: a number a chapter row holds — by its override-aware number, a deleted chapter's row
included — is marked on that row exactly as the library's bulk mark-read does (`viaBook`); a number the listing
above has and no row holds becomes a read *mark* (`marked`); anything else is skipped as `not_listed`, because
the listing is the authorisation, as it is for a fetch. The POST answers `{ok, marked, viaBook, skipped:
[{number, reason: 'not_listed'}]}`, the DELETE `{ok, unmarked, viaBook}`. Re-marking keeps the first mark's
time. The DELETE is not checked against the listing — it only removes the caller's own rows, and a mark can
outlive the listing row it was made on. Neither writes a reading event, so stats, streaks, the household
leaderboard and Wrapped do not move, and neither needs the download permission: a mark costs no bytes. When a
marked chapter later lands on the server, the scan turns the mark into ordinary read progress on it, stamped
with the mark's time — clamped to just before the file's own time, so the read-chapter cleanup never takes a
file the sweep has just fetched. A merge carries marks to the surviving series (the earlier of two marks on
one number wins), **Forget** deletes them and counts their owner among the members who lose history, and the
library's bulk **mark unread** clears them too; bulk **mark read** and the series page's **Mark all read**
never create them. After a POST that changed something, the trackers get ONE push for the series (one that
only added marks pushes only with the Komga ghost-chapters setting on, since marks count for nothing without
it) — and a mark reaches AniList, MyAnimeList or Kitsu only as part of a *contiguous* run of read chapters
from the start, only with the Komga ghost-chapters setting on (below), never as a lone tick: real chapters read to 12 plus one mark
on 1000 still sends 12, while marks on 13–200 behind them send 200. A DELETE pushes nothing; the tracker stays
ahead, the safe direction.

**Translated by.** `GET /api/series/:id/groups` answers `{checkedAt, content: [GroupStat]}`, one entry
per scanlation group, sorted by releases descending:
`GroupStat = {name, releases, first, last, lastReleaseAt, cadence: {kind, intervalDays, daysSince, quiet},
onDisk, chapters, langs, weeks}`. `releases` counts the chapters the group released — distinct numbers across every
followed source, so a second copy of a number (a follower listing it too, a re-upload) is not a second release,
while a joint release counts once for each of its groups; `chapters` are the numbers it released, ascending, with
`first`/`last` the ends of that list; `onDisk` is how many live chapters on this server are stamped with the
group; `langs` the languages its copies are in. `cadence.kind` comes from the median gap between the group's
last ten release *days* (a day with several chapters is one release day, so a group that ships two at a time
is weekly, not daily) — `daily` (≤ 1.5 days), `weekly` (≤ 9), `monthly` (≤ 40), `irregular`, or `unknown`
with fewer than two distinct dated days — and `quiet` is true when the silence since `lastReleaseAt` exceeds
three intervals (never less than 14 days), or 45 days when the rhythm is unknown. `weeks` (since v0.34.0)
is twelve booleans, oldest first, newest last — index 11 is the seven days ending now — true for each week
the group released in, from the same dates; the series page draws them as an activity strip. Groups are
merged by the same equality the release rules use; the name shown is the first spelling seen on disk, else
the first listed. Since v0.33.0 the listing keeps *every* copy the sources list, not only the chosen one,
and this is read from those copies plus the file stamps — never from the sources on a page open, so
`checkedAt` is how old the answer is. Any account that can open the series may read it; ranking and blocking
is the admin route below.

**Chapter versions.** `GET /api/series/:id/versions` answers `{checkedAt, otherLanguage, content: [{number, copies: [Copy]}]}`
for every listed number, `Copy = {key, source, sourceName, groups, scanlator, lang, otherLanguage, pages, publishedAt,
chosen, blocked, onDisk}` — `key` is `<source>:<sourceId>`; `chosen` marks the copy the release rules picked
at the last check; `blocked` means every group on the copy is blocked by the effective preferences (a copy
with no groups is never blocked); `onDisk` is best effort — a live chapter for the number came from the same
source with the same group stamp, or, for a file with no stamp, this is the chosen copy. A `source` and
`sourceId` from here make a *pick* (below). A number listed before v0.33.0 has `copies: []` until its next
check. Since v0.62.0 a copy's `otherLanguage` is its language when it is known to be another than the series'
(a copy the release rules never take), and the answer's `otherLanguage` is `{series, langs, bookIds}`: the
chapters on the server in another language that a listed copy in the series' language can replace, for the
admin refetch below, or null.

### Sources
```
GET    /api/sources               GET    /api/sources/find
GET    /api/sources/detail        GET    /api/sources/search
GET    /api/sources/search-all    GET    /api/sources/latest
GET    /api/sources/jobs          POST   /api/sources/add
GET    /api/discover/trending     POST   /api/sources/fill/scan
GET    /api/discover/works        GET    /api/discover/because
GET    /api/discover/recommendations
GET    /api/discover/state        PATCH  /api/discover/state
PUT    /api/discover/items/:key   DELETE /api/discover/items/:key
DELETE /api/discover/hidden
GET    /api/sources/fill/scan/:id POST   /api/sources/fill
POST   /api/sources/fetch
GET    /api/sources/archive       POST   /api/sources/archive
GET    /api/sources/edition-candidates
POST   /api/sources/archive/:seriesId/pause
POST   /api/sources/archive/:seriesId/resume
DELETE /api/sources/archive/:seriesId
```

**Filling a series' gaps.** `POST /api/sources/fill/scan` takes `{seriesId, altTitle?}` and answers with what
is missing, a short-lived `planId`, and every source that was checked — including the ones it refused, with
the reason and the measured overlap. `POST /api/sources/fill` then takes
`{planId, source, sourceSeriesId, numbers[]}`.

Since v0.48.4 the scan answers as it goes. A source behind Cloudflare can take 90 s to answer, and a scan
that waited for the slowest source outlasted the timeout of the reverse proxy in front of it. The POST
starts the scan, or joins the one the same person is already running for the same series and title, and
answers after `SCAN_FIRST_ANSWER_MS` (2.5 s) with what has arrived: `done`, `scanId`, the candidates so far,
`asking` (the sources it is waiting for, `{source, name}`) and `waiting` (how many have not had a turn).
`GET /api/sources/fill/scan/:id` answers the same shape with the rest, to the person who started the scan
only (`404 scan_gone` to anyone else, and once a finished scan has aged out with its plan). `refusal` comes
with `done`. The plan is usable while the scan runs: a candidate appears only once its chapters are in it.
One person may run three scans at once; a fourth answers `429 busy`.

The split is deliberate. Chapter URLs never leave the server: the client names chapter NUMBERS, and only ones
that the quoted plan actually offered for that source. A chapter fetched from the wrong series would land as
`Chapter <n>.cbz` exactly where the right one belongs and look identical in every listing, so nothing is
fetched until a person has been shown which source, which title on it, and how many chapters.

The scan's answer also carries `following`: the source ids the series is already followed on, so a client
can mark a candidate as followed instead of offering to follow it twice (present on the `too_few_chapters`
early answer as well). Each candidate's `count`, `first` and `last` describe one copy per chapter number,
chosen under the series' release preferences with the patience switched off, so a fill of `[n]` lands one
file even when the source lists chapter `n` from three groups. `GET /api/sources/detail` counts the same
way, under the server-wide preferences, so the "120 chapters" the add dialog shows is the 120 the add would
land and not the 200 rows the source listed. Since v0.33.0 the detail also carries `groups: [GroupStat]`
(who translates it, from the same chapter list — no second source call, `onDisk` 0) and `versions`, how many
numbers the source lists in more than one copy. Its `summary` is plain text: HTML and Markdown are stripped
(MangaDex describes in Markdown), link text kept. The same strip is applied to the description an add
writes into the ComicInfo and, since v0.34.0, to every series' `metadata.summary` on the way out of
`GET /api/series/:id` and the listings — so a series added before v0.34.0 whose stored summary still holds
`**Year:** 1997 ---` reads clean without a migration.

**Fetching ghost chapters.** `POST /api/sources/fetch {seriesId, numbers?[], picks?[], floored?}` (at least one of
the two, at most 300 combined; numbers 0–1,000,000) fetches chapters from the listing above. What authorises a fetch is the *listing*: a client
names chapter numbers, and only a number the sources list has anything to fetch from — the same footing
as the fill plan, and for the same reason (no chapter URL ever crosses the wire). The listing is refreshed
first (a check with no downloads), so what is fetched is the copy the release rules choose *now* — a group
ranked a minute ago counts; a source that does not answer leaves the last listing standing. A `held`
number is fetched regardless of patience, because a person clicking Fetch on a "waiting for group B" row
is saying they will take it, but the blocklist is never ignored — a `blocked` number has no copy to fetch;
unblock the group and check again. A manual fetch resets the chapter's retry cap. With `floored: true` (since
v0.48.3) `numbers` are whole chapters: 12 takes every listed chapter from 12 up to 13, so 12 and 12.5 — the
numbers the fill scan reports, which is what the Find missing chapters dialog sends. The answer is
`{ok, started, folder, total, skipped: [{number, reason}]}` with `reason` one of `not_listed` (run
**Check for new chapters** first), `blocked_group`, `other_language` (since v0.62.0: every copy of the number is in
another language than the series' -- a pick takes one anyway), `already_here` (a live chapter, not a tombstone),
`source_unavailable` (adapter not loaded or disabled, or a source the series no longer follows), `cooldown`, `later`
(since v0.79.0: the chosen copy's source is in a cooldown and no other followed source lists the number; with
*Finish downloads on their own* on it downloads on its own when the source can answer -- a number another followed
source lists is fetched from that one instead),
`over_cap` (with `floored`, a chapter past the 300 the expansion reached — press again for the rest);
**409** `nothing_to_fetch` (with `skipped`) when nothing is fetchable, **409** `busy` while a download for
that series is running — since v0.37.0 that includes the series a bulk *Fetch newest* run is currently
inside, for that one series and only while the run is on it (the same test guards `/api/sources/fill` and
the admin `chapters/refetch`); the rest of the library is not locked — **404** for a series the caller
cannot see. Same permission gate as the fill:
`canDownload: false` is refused by the whole `/api/sources` surface, and a source outside the account's
age cap answers **403**. Progress is on `GET /api/sources/jobs` under the series' `folder`.

Since v0.55.4 ([#158](https://github.com/AngeloSha/uchiyomi/discussions/158)) a fetch by `numbers` is spread over the
sources the series follows when they carry the same release of a chapter (the same scanlation group; or no group named,
the same language and page counts that agree): each chapter is taken from the one this job has asked least, a source
downloading at full speed before one a 429 has slowed, and up to three chapters come in at once, one per image server
(two sites whose pages come from one server count as one). A source that is switched off, in a cooldown, refusing this
job or outside the account's age cap is never taken this way. A `pick` never moves, nor a number once picked by name
(`lib_books.picked_at`), nor anything for a series numbered by posting order or with its own source order. A chapter
that fails is filed under the source it was asked from.

**Download progress.** Since v0.40.0 a job may carry `switched: [{number, from, to, why?}]`, one entry for
each chapter completed from a different followed source after its first copy failed. `why` is
`"rate_limited"` when that was the reason for the switch; it may be absent for an ordinary failure. It may
also carry `partial`, the count of chapters this job saved with repair placeholders. Both fields are
additive and absent when their count is zero. An explicitly pinned copy never switches. A 403/429 refusal
never becomes a partial chapter or starts a source hunt; a copy from an already-followed source may still
land, with `why: "rate_limited"` when appropriate.

**Picks — fetching one specific version.** `picks: [{number, source, sourceId}]` names copies out of
`GET /api/series/:id/versions` instead of numbers. A pick is authorised by a matching entry among the
number's stored copies — `not_listed` otherwise, and the skipped entry then carries the `source` and
`sourceId` asked for — and its source must be followed and available (`source_unavailable`, `cooldown`)
exactly as for a number. What a pick does *not* go through is the group rules, **the blocklist included**:
the blocklist governs what the sweep takes on its own, the versions list labels a copy `blocked`, and a
person who taps Fetch on it anyway has chosen that one copy on purpose. What a pick never overrides is
`already_here`: a live chapter for the number is replaced by the admin's re-fetch, not by a member naming
another copy. A number named in both lists is fetched as its pick; a second pick for the same number is
skipped as `duplicate` (the first was handled, this one was not). The audit line (`series.chapters_fetch`)
carries `picks`.

### Bulk actions
```
POST   /api/library/bulk/read     POST   /api/favorites/bulk
POST   /api/collections/:id/items/bulk
POST   /api/library/bulk/newest   GET    /api/library/bulk/newest
```
The first three take `{ seriesIds: [...] }`, up to 500. An id that no longer exists is reported in `skipped`
rather than failing the batch. Marking read deliberately writes no reading events, so importing a backlog
does not inflate streaks or the leaderboard.

**Fetch newest** (since v0.37.0) is the one bulk action that fetches bytes from sources, so it is a detached
job rather than a request that waits, and it carries the download gate the whole of `/api/sources` sits
behind. `POST /api/library/bulk/newest {ids: [...]}` — 1 to 500 series ids of 1–64 characters, duplicates
counted once — starts it and answers **202** `{ok: true, total}` at once (`total` = distinct ids asked). A
member whose `canDownload` permission is off (or whose account row cannot be read — it fails closed; admins
are exempt, an absent permission allows) gets **403** `forbidden` *You don't have permission to download
chapters.*; a body that is not `ids` (the old `seriesIds` key included) is **400** `bad_request` *ids: one to
five hundred series ids.*; while a run is going, **409** `busy` *A Fetch newest run is already going. Wait
for it to finish.* — one run per server, never queued. Ids the caller cannot see (hidden, merged, in a
library they are not granted, nonexistent) are not an error: they go into the run as `skipped` *Not in your
library.* and count towards `total`. One `download.bulk_newest` audit row per start, `{count, asked}`. The
run is not refused while the nightly sweep is going (a sweep can take hours); the downloader skips a file
already on disk, so the worst overlap is one listing asked twice.

The rule, per series: take the **newest release the series' sources list** (the maximum across every
followed source, chosen by the release preferences) and nothing else. If a live row holds it the series is
`up_to_date`; if the shelf holds it only as a tombstone the read-chapter cleanup, *Delete from server* or
*Delete files* left (`pruned_reason` NULL or `'deleted'`, no live row beside it) the series is `skipped` —
those bytes went by someone's decision, and the reason names the way back — while a `'missing'` tombstone
from the verify task is not held and is fetched; otherwise that one number is fetched with the series'
*latest N* floor ignored for it alone (the floor is never moved, and nothing below it is fetched, so a
caught-up Latest-N series answers up to date rather than back-filling), the retry-cap ledger for that number
cleared first as the series page's *Fetch* does. A number held for a preferred group is honoured, not
overridden (a bulk button is not a per-copy pick); a source the account's age limit excludes, a source in a
cooldown, and a source listing nothing are each skipped with their reason. A source the admin disabled is
never asked for its listing: a series whose every source is disabled is skipped at once with no network
call, and one that also follows a live source is asked on that one only. A file already on disk without a
row is scanned in and reads up to date. Only after a source was actually asked does the job pause the
sweep's 1.5 s before the next series — ids not in the library, disabled sources and cooldowns are not
paced; one library scan runs at the end, then dates and provenance are stamped on every landed chapter.
While the run is inside a series, that series' folder reads busy to `POST /api/sources/fetch`,
`/api/sources/fill` and the admin `chapters/refetch` (**409** `busy`), and to nothing else.

`GET /api/library/bulk/newest` always answers **200** `{running, done, total, startedAt, results:
[{id, title, outcome, reason?}]}` — the current run, or the last one (in memory: a restart forgets it; before
any run everything is zero, `startedAt` null, `results` empty). `outcome` is `downloaded`, `up_to_date`,
`skipped` or `failed`; `reason` is a sentence, present on every outcome but `downloaded` (*Chapter 12 is
already here.* — a live row holds it; *Chapter 12 was already on disk and is in the library now.*; *Chapter
12 was deleted from this server on purpose. Fetch again on the series page brings it back.* — `skipped`, the
newest chapter is a cleanup or Delete-files tombstone with no live row, nothing is fetched and the tombstone
is untouched; *Chapter 12 is being held for the preferred group. Pick a copy on the series page to take it
now.*, *Its source is disabled by the admin.*, *That source is not available on this account.*, *Its source
lists no chapters.*, *No source is installed for this series.*, *Its source is in a cooldown. Try again
later.*, *Not in your library.*, *A download for that series is already running.*, *The server is shutting
down.*, *Its source did not answer.*, *Chapter 12 could not be saved. The Health page has the details.*, *The
library disk is full.*); `title` is `""` for an id outside the caller's library. `results` are in the order
the ids were given, which is the order they were started, and they are returned only to the account that
started the run and to admins — every other member gets the counts with `results: []`, since a title from a
library they were not granted must not leak through someone else's selection. A server shutdown ends the run
between series; the rest read `skipped` *The server is shutting down.*

### Personal
```
GET    /api/favorites             POST   /api/favorites
PUT    /api/keep-reading/:seriesId   GET /api/keep-reading/hidden
DELETE /api/favorites/:seriesId   PUT    /api/favorites/order
GET    /api/history
GET    /api/stats                 GET    /api/wrapped
GET    /api/stats/time            GET    /api/series/:id/reading-pace
GET    /api/stats/insights
GET    /api/settings              PUT    /api/settings
GET    /api/collections           POST   /api/collections
GET    /api/collections/:id       PATCH  /api/collections/:id
DELETE /api/collections/:id       POST   /api/collections/:id/items
PUT    /api/collections/:id/items DELETE /api/collections/:id/items/:seriesId
GET    /api/notes                GET    /api/notes/:seriesId
POST   /api/notes
PATCH  /api/notes/:id             DELETE /api/notes/:id
PUT    /api/ratings/:seriesId     DELETE /api/ratings/:seriesId
GET    /api/tokens                POST   /api/tokens
GET    /api/bookmarks             PUT    /api/bookmarks/:bookId/:page
DELETE /api/bookmarks/:bookId/:page
DELETE /api/tokens/:id            POST   /api/opds/token
GET    /api/profiles              POST   /api/profiles
PATCH  /api/profiles/:id          DELETE /api/profiles/:id
GET    /api/opds/token            DELETE /api/opds/token
PATCH  /api/opds/token
GET    /api/trackers              POST   /api/trackers/anilist
POST   /api/trackers/:provider/connect
POST   /api/trackers/:provider/test
POST   /api/trackers/anilist/backfill
POST   /api/trackers/:provider/resync/:seriesId
DELETE /api/trackers/:provider
GET    /api/push/key              POST   /api/push/subscribe
POST   /api/push/unsubscribe
```

### Chapter comments
```
GET    /api/books/:id/comments    POST   /api/books/:id/comments
PATCH  /api/comments/:id          DELETE /api/comments/:id
PUT    /api/books/:id/reaction    DELETE /api/books/:id/reaction
GET    /api/series/:id/comments
```

A chapter's talk (v0.87.0), for the members who may open its series: a chapter in a series the caller may not open
answers **404**, as a missing one does. `GET /api/books/:id/comments` answers `{on, comments, reactions}`: comments oldest
first as `{id, user: {id, name, avatar}, body, page, createdAt, editedAt, mine}`, reactions as `{user, emoji, mine}`.
`on` is false where there is nobody to talk to (one enabled member, or the Komga backend), and, since v0.90.0, for a
caller who switched **Comments and reactions** off (`comments: false` in their settings; `/auth/me`'s `talk` says whether
the server has talk at all, so the switch is offered only there). A comment is plain text, 1 to
2000 characters; `page` is the page it was written on in the reader. Each member has one reaction a chapter, one of
❤️ 😂 😭 😱 🔥 🤯: `PUT` sets or changes it, `DELETE` takes it back. While the account's Incognito reading is on, a
comment or a reaction is refused with **403** `{ "error": "incognito" }`. Only its author edits a comment; its author
or an admin deletes it (an admin's removal is audited). A new comment sends a push to the members who commented on that
chapter before and may still open the series, unless they switched Comments and reactions off. `GET /api/series/:id/comments` lists the chapters with talk as
`{bookId, comments, reactions, top}`. None of these exist on Uchiyomi Desktop.

**Account settings.** `GET /api/settings` answers the caller's whole forwards-compatible object; `PUT /api/settings`
takes top-level keys directly and merges them into that object (an object value is replaced whole). Unknown keys stay
accepted and retained for compatibility. v0.55.8 validates three public keys, and v0.60.0 a fourth:

- `librarySort: 'updated' | 'new' | 'az' | 'unread'` (since v0.58.0 also `'popular' | 'score' | 'rating' | 'chapters'
  | 'read'`, since v0.61.0 `'soon'`, Releasing soon), the Library's saved default. A valid URL sort wins for that
  visit; the web writes this key only from a direct sort-control click, so opening a shared URL does not change it.
- `librarySortDir: 'asc' | 'desc' | null` (since v0.60.0), the Library's saved sort order (High to low is `desc`); null
  goes back to the sort's own direction. A valid `dir` in the Library URL wins for that visit.

**Outside ratings and the new sorts** (since v0.58.0). Every series the library routes enrich (the Library search,
Home's rails, the series page) carries `yomi.anilist: {id, score, popularity} | null` (`id`, the AniList entry's id,
since v0.60.0: `https://anilist.co/manga/<id>`) — AniList's score out of 100 and how
many AniList users list the entry, read through the series' checked AniList link — beside the caller's own
`yomi.rating`, and `yomi.lastReadAt` (when the caller last read in it). The server refreshes them in the background
(`anilist_scores`, keyed by AniList id): a few minutes after boot and every six hours, only entries with no row or one
older than three days, fifty per request; never for a library whose AniList lookups are off. `POST /api/series/search`
sorts by `popularity`, `score`, `rating`, `chapters` and `lastRead` (see the OpenAPI), and `GET /api/home` carries
`popular`, Home's "Most popular in your library".
- `homeCollections: string[]`, ordered, de-duplicated, at most three collection ids owned by the caller -- or, since
  v0.61.0, shared with the household by another member. Missing means the legacy first three nonempty Lists; `[]`
  explicitly means no Home List rails. A selected empty List keeps its slot. Home ignores an already-stored stale or
  unreadable id and the web app omits it on the next edit; the API refuses a request that tries to add one (another
  member's private List, a malformed id).
- `showAllChapters: boolean`, the account-wide unpaged chapter-list switch.
- `notifyOnlyNext: boolean`, "Only tell me about my next chapter", off by default. When on, the account's web push and
  the messages of notification targets aimed at it mention a series' new chapters only when one of them is the chapter the
  series page's reading button would open (nothing half read; with chapters finished, the first unfinished one after the
  highest finished; with none finished, the first). An announcement that names no chapter is always sent. Anything but
  a boolean is refused with 400 `bad_settings`.
- `incognito: boolean` (since v0.61.0), **Incognito reading**, for the whole account and enforced by the server: progress
  is still written, so Keep reading and every resume work, but no reading event is recorded -- history, streaks,
  Wrapped, the leaderboard, the household's Top 10 and member activity never see it -- and nothing is pushed to a
  tracker automatically, whichever client wrote the progress (the app, Mihon's read-progress PUT, a listing's marks, a
  bulk Mark read). The deliberate *Push everything finished* and resync still push. `PUT /api/books/:id/progress`
  also takes `incognito: true` for a chapter read while it was on and sent after it went off (the offline outbox).
  When a series is next pushed with it off, the tracker is told the series' real highest chapter and catches up.

The earlier `reader` object (including `coverEdges`) and `listSorts` map remain additive keys on the same object, and so
do two of v0.66.0's, kept as written and read by the web app alone: `homeRails: {order: string[], hidden: string[]} | null`,
Home's rails as the reader arranged them (keys such as `continue`, `newEpisodes`, `lists`, `top10`; missing or null is
the default order, and the app puts a rail it does not find in `order` where the default puts it), and `tone: 'oled' |
'graphite' | 'midnight'`, the background (anything else is OLED black, the default).

**Reading time** (since v0.61.0). `GET /api/stats/time?days=90&tz=Asia/Kolkata` answers the signed-in reader's own
reading time, worked out from their page turns (`reading_events`; nothing new is recorded): `{tz, days, week: {ms,
chapters}, month: {ms, chapters}, year: {year, ms, chapters}, window: {ms, chapters, perChapterMs, byHour, byDevice}}`.
Every device goes into one timeline, so two devices at once never count twice and a replayed turn adds nothing; the gap
to the next turn counts in full within the page's allowance (five minutes, stretched for a tall strip by its
height-to-width ratio over four, at most thirty), a longer gap is a break that counts nothing, and each sitting adds one
typical page (the window's median counted gap, 5–90 s, 20 s when there is none) for the page it opened on, which the
reader never reports. `week` and `month` are rolling 7 and 30 days, `year` the UTC calendar year `/api/wrapped` counts,
`window` the last `days` (7–400) with `perChapterMs` (the median time of the chapters finished in it; null under three),
`byHour` (24 values in `tz`, an IANA name; UTC when it is not one) and `byDevice` (`{name, ms}`, named by the reader's
own sessions). `GET /api/series/:id/reading-pace` answers `{perChapterMs, from: 'series' | 'all' | null}` for the series
page's "Catch up in": the series' own median over a year when three or more of its chapters were finished, else the
reader's 90-day median; 404 for a series they may not open. `GET /api/wrapped` takes `tz` too and adds `tz`, `ms` (the
same figure as the Studio's year), `perChapterMs` and `byHour`. The leaderboard and the admin's member stats stay
counts of chapters.

**Finished chapters count once** (since v0.70.0, [#264](https://github.com/AngeloSha/uchiyomi/issues/264)). One
read-through writes two completed reading events (the page before the last already counts as the end, and the last page
sends its own), so every count of finished chapters is a count of distinct chapters, as `/api/leaderboard` always was:
`/api/stats`' `chapters_completed` (and the badges on it), `weekChapters`, each `byDay` entry (a chapter finished twice in
a day is one; read again on another day it counts on that day too, as the streak does) and `windowChapters`, new, the
`days` window's chapters each once; `/api/wrapped`, whose months, weekdays, days and top series count each chapter on
the day it was first finished that year; `/api/stats/time`'s `chapters`; and `/api/admin/stats`' member `total` and `week`.
They are counted from reading events, never from a chapter's read mark, so marking a chapter read from a list does not
count and reading it afterwards does.

**All time and Insights** (since v0.75.0). `GET /api/stats?days=all` ([#265](https://github.com/AngeloSha/uchiyomi/issues/265))
answers every UTC day from the reader's first read to today, dense as the other windows (at least 7 days, at most 3660,
about ten years), with `days` saying how many that was; any other `days` is still clamped to 7–400.
`GET /api/stats/insights` is the raw material of **Profile → Insights**, the reader's own history from `reading_events` (so
an Incognito read is in none of it), each finished chapter once: `{now, bestDay: {day, chapters} | null, bestWeek: {start,
chapters} | null, series}`. `bestWeek` is a Monday-to-Sunday UTC week and `start` its Monday. `series` has one row per
series the reader has a recorded read in, `{id, title, source, genres, total, read, lastReadAt, recent, thisMonth,
prevMonth}`: its chapters (hidden notice chapters left out), how many they have finished, when they last read it, and the
chapters of it they finished in the last 28 days, this UTC month and the month before. It is listed by the rule every rail
follows (18+ follows the Show 18+ switch, a series the reader may not open is absent). The app works the backlog, the
completion funnel, the genre and source mix and "at this pace, finished by" out from it.

**Release radar** (since v0.61.0). Every enriched series also carries `yomi.radar: {nextAt, dueUntil, quietAfter,
lastAt, every, kind, steady, ended, basis} | null` — the server's estimate of when its next chapter comes (`series_radar`,
one row per series, ISO times). The evidence is the dates its sources list for the chosen copies of what it may take
(`basis: 'source'`; a blocked number and a hidden notice never count), or, where those date too little or have gone
stale, when its chapters arrived on this server (`'arrival'`: a chapter counts only if its number is above every one
that came before it, so a re-download, a filled gap or the slow archive's back catalogue is never a release). Both are
clustered into releases as the scanlation-group cadence is (uploads under twelve hours apart are one). `kind` and
`every` (the median gap in days) are that cadence; `nextAt` and `dueUntil` are null unless there are four releases or
more, mostly evenly spaced, shipping daily, weekly or monthly, from a series not ended or on hiatus. `steady` is a
series that keeps one weekday (the estimate sits on it). From `nextAt` to `dueUntil` the next chapter is due any day,
after that it is late, and from `quietAfter` (three intervals, a fortnight at least, or 45 days with no rhythm) the
series is quiet. The row is rewritten after every listing refresh (the sweep, Check now, the add) and after a sweep or a
Check now lands chapters, and once at boot for a series that has a source and none. `null` for a series with no
source or nothing dated. `POST /api/series/search` sorts by `releasing` (Releasing soon: soonest first, a series with
no estimate in force after the rest), and `GET /api/updates/expected` answers `{content: Series[]}`, the caller's
Expected this week: their favourites and the series they read in the last 90 days whose `nextAt` is before seven days
from now and that are not yet quiet, monitored series only, soonest first, at most 30, each as a listing shows it to
them (libraries, age cap, 18+ switch).

**Lists** (collections; the app's *Lists*). `GET /api/collections/:id` answers `{id, name, accent, sort_order, items}`:
the list's series in its own order (`position`, which `PUT /api/collections/:id/items {seriesIds}` rewrites; since
v0.55.7 `POST /api/collections/:id/items` adds a series at the end, as the bulk add does), each enriched like every
listing — `yomi.unread` is the cover's unread badge, against the caller's own progress — and a series hidden by the
18+ switch or an age cap left out. Since v0.55.7 ([#164](https://github.com/AngeloSha/uchiyomi/discussions/164)) each
item also carries `lastReadAt`, when the caller last read in the series (their own progress only; null if never), and
`latestChapterAt`, when its newest chapter arrived (the newest chapter file's time, as the Library's *Updated* sort
uses; null without a chapter), for the list's sorts. The web app sorts a list itself, a list being one request: the
list's own order (the default), A–Z, Z–A, last read, most unread and latest chapter, ties kept in the list's order.
The order chosen for each list is kept in the caller's settings, `PUT /api/settings {listSorts: {"<list id>": "az" |
"za" | "read" | "unread" | "latest"}}` — the whole map, since the settings merge top-level keys; the list's own order
is not stored. The reader's defaults are the settings' `reader` object, and since v0.55.7 (#170) it carries
`coverEdges` (default `true`): `false` takes the cover's colour off the reader's top and bottom edges.
`homeCollections` controls which zero to three Lists also appear on Home and in what order. Home shows up to twelve
series per selected rail; an empty selected List reserves its position and appears once it has a series.

**Smart and shared Lists** (since v0.61.0). `POST /api/collections {name, accent?, query?, shared?}`: a `query` makes a
*smart* list, a saved Library search in the Library URL's own words -- `{v: 1, q?, read?: 'UNREAD' | 'IN_PROGRESS' |
'READ', status?, genres?, lib?, src?, anysrc?, author?, sort, dir?: 'asc' | 'desc'}`, `src: '-'` being *No source* and `sort`
one of `updated`, `read`, `new`, `popular`, `score`, `rating`, `chapters`, `unread`, `az` -- answered with the
Library's own search, one card per work, for whoever opens it; an unknown key or an oversized value is **400**. A
list's kind is fixed when it is made: `PATCH /api/collections/:id {query}` replaces a smart list's search and is
**400** `not_smart` on a hand-picked one; the item routes on a smart list are **409** `smart_list`. `shared: true`
(on create or PATCH) lets the rest of the household read the list -- never change it: PATCH, DELETE and the item
routes are the owner's, and someone else's list answers **404** (the item routes answered `{ok: false}` before).
`GET /api/collections/:id` answers the owner's lists and shared ones, with `kind`, `shared`, `mine`, `owner`
(`{id, name, avatar}`, someone else's list), `query` (to the owner alone) and `total`, the series it shows this caller
in all; `?limit=1..200` caps the items (a Home rail asks for twelve), and a smart list is capped at 200 without it.
What a list shows is always the caller's view of it: their libraries, age cap and 18+ switch, and their own reading
for `read`. `GET /api/collections` with no `scope` is unchanged -- the caller's hand-picked lists with the stored count
-- and `?scope=all` adds their smart lists and the household's shared ones, counted for the caller, a shared list that
shows them nothing left out. Each of those carries `preview`: the ids of its first series the caller may see, at most
four, in the list's own order -- the covers on its card in Lists.

**Pick back up and Hidden gems** (since v0.61.0). `GET /api/home` carries `pickUp`, up to twenty books shaped like
`onDeck` with `stoppedAt`: the chapter to resume each series last read 90 days to two years ago in which the caller
finished at least one chapter -- never one `onDeck` holds -- most recent first; and `gems`, up to twenty series with an
AniList score of at least 75 that nobody on the server has read in any language edition, one per work, best score
first (empty on a Komga backend).

**Progress trackers.** `GET /api/trackers` is the caller's own connections, every provider listed connected
or not; `POST /api/trackers/:provider/connect` takes a pasted token and `DELETE /api/trackers/:provider`
drops it. Since v0.61.0 ([#190](https://github.com/AngeloSha/uchiyomi/issues/190)) AniList's entry carries
`authorizeUrl` — `https://anilist.co/api/v2/oauth/authorize?client_id=53603&response_type=token`, the project's
public AniList client: open it, approve, and AniList's own pin page shows the token to paste (an implicit grant;
nothing comes back to this server and no secret is involved). MyAnimeList and Kitsu have no such page;
[USAGE.md](USAGE.md#getting-a-myanimelist-token) has the commands that get theirs, and since v0.71.0 (#244) for
MangaUpdates, whose login API answers a session token the person pastes like the others (`provider` `mangaupdates`;
there is no sign-in through this server, so a password never passes through it). Every MangaUpdates call waits its
turn at one a second, shared with Discover's name lookups. Connect checks the token with
the service first, and only the service's verdict on it is a **400** `rejected`: no answer at all (a timeout, DNS, a
refused connection) is a **502** `tracker_unreachable`, and an answer that turned the request down for another
reason (Cloudflare's 403 in front of AniList, a 429, a 5xx) is a **502** `tracker_refused` `{status}` — neither
means the token is bad. `POST /api/trackers/:provider/test` asks the service whether the saved token still works
and answers **200** `{ok, verdict, account?, status?}` with `verdict` one of `connected`, `rejected`,
`unreachable`, `refused`, `expired` or `not_connected`; it writes nothing (not even `last_error`), sends no token
past its `expires_at`, and allows six tests a minute per account (**429** after). A push goes out for the caller alone when they finish a chapter of a linked series, never below
the floor `tracker_progress` holds for them (see the reviewable import under Admin, `/run`). Since v0.61.2
([#201](https://github.com/AngeloSha/uchiyomi/issues/201)) a push first reads the series and the caller's entry from
the service and sends nothing when the entry is already at or past that chapter. The status it sends comes from what it
read: *completed* only when the service says the series has ended (AniList `FINISHED`/`CANCELLED`, MyAnimeList
`finished`/`discontinued`, Kitsu `finished`, MangaUpdates `completed`) and gives a chapter count the push reaches; a re-read stays one (AniList
`REPEATING`, MyAnimeList `is_rereading`, Kitsu `reconsuming`; MangaUpdates has no such flag); an entry completed on a series that has ended stays
completed; anything else is *reading*. Before, every chapter on this server read meant *completed*, a series still
coming out included. Pushes in one account's lane to one service are 2.4 s apart (a read and a write each). Only a **401**
from the service — or AniList's "Invalid token" **400** — is a verdict on the token, and disables the
connection with `last_error` = `the tracker rejected the saved token -- reconnect to resume syncing`; a
**403** (Cloudflare in front of AniList, MyAnimeList's request block, a forbidden Kitsu action) is recorded
as a plain sync error and retried on the next chapter, the connection kept. A token past its `expires_at`
is not sent: `last_error` reads `the access token has expired -- reconnect to resume syncing`, connection
kept. `POST /api/trackers/:provider/resync/:seriesId` is the one deliberate way **down**: it deletes the
caller's floor for that series on **that provider** only (`anilist`, `myanimelist` or `kitsu` — any other
name is **404** `unknown_provider`) and pushes the current local count at once, lower or not, even below what the
service's own entry holds (since v0.61.2 every other push leaves such an entry alone). No web
control calls it; the app's own repair for a floor the tracker has since corrected is to read the list
again. A local count that drops below a number this app already sent is refused with `last_error` =
`not syncing: this series now works out to chapter N, below the M already sent. Import your list again under
Admin → Import (From your tracker) to take the tracker's current number, or ask an admin to.`

### Offline downloads
```
GET    /api/downloads             POST   /api/downloads
POST   /api/downloads/series-metadata
DELETE /api/downloads/:bookId     GET    /api/books/:id/download-manifest
```

The chapter manifest can include a numeric `numberSort` for reading order and the caller’s
`readProgress` (`page`, `completed`, `lastModified`). The timestamp records when the position was
saved so a download can preserve more recent progress on the device.

### Admin
```
GET    /api/admin/stats           GET    /api/admin/health
GET    /api/admin/health/summary  POST   /api/admin/health/ignore
POST   /api/admin/health/autofix  GET    /api/admin/health/autofix
GET    /api/admin/health/autofix/:runId POST /api/admin/health/autofix/stop
GET    /api/admin/settings        PATCH  /api/admin/settings
GET    /api/admin/translate       PUT    /api/admin/translate
DELETE /api/admin/translate       POST   /api/admin/translate/download
GET    /api/admin/notify-targets  POST   /api/admin/notify-targets
PATCH  /api/admin/notify-targets/:id DELETE /api/admin/notify-targets/:id
POST   /api/admin/notify-targets/:id/test
GET    /api/admin/install-ping/preview
GET    /api/admin/limits
GET    /api/admin/network         PATCH  /api/admin/network
GET    /api/admin/users           POST   /api/admin/users
PATCH  /api/admin/users/:id       DELETE /api/admin/users/:id
GET    /api/admin/sessions        DELETE /api/admin/sessions/:id
GET    /api/admin/audit           GET    /api/admin/tasks
POST   /api/admin/tasks/:id/run   POST   /api/admin/library/scan
GET    /api/admin/tasks/repair/status  GET    /api/admin/tasks/repair/runs
GET    /api/admin/tasks/rescan/status  POST   /api/admin/tasks/rescan/apply
POST   /api/admin/update          POST   /api/admin/update/:id
GET    /api/sources/popular      GET    /img/sources/icon/:id
DELETE /api/sources/jobs/:folder  POST   /api/sources/jobs/:folder/cancel
GET    /api/sources/preview       GET    /api/sources/preview/pages
GET    /img/sources/preview
GET    /img/series/:id/copy-page
POST   /api/sources/runs/:kind/cancel
DELETE /api/sources/runs/:kind
GET    /api/admin/sources         POST   /api/admin/sources/:id/:action
POST   /api/admin/sources/:id/test
PUT    /api/admin/sources/:id/age-rating
GET    /api/admin/sources/:id/preferences POST   /api/admin/sources/:id/preferences
DELETE /api/admin/sources/:id/preferences/:key
POST   /api/admin/sources/:id/retire GET    /api/admin/sources/overview
POST   /api/admin/sources/check   GET    /api/admin/sources/check
POST   /api/admin/sources/find    GET    /api/admin/sources/find
POST   /api/admin/sources/find/stop
POST   /api/admin/sources/find/:runId/follow
POST   /api/admin/sources/find/:runId/dismiss
POST   /api/admin/sources/find/:runId/promote
GET    /api/admin/sources/:id/replace-preview
POST   /api/admin/sources/reload  GET    /api/admin/sources/custom
POST   /api/admin/sources/custom  DELETE /api/admin/sources/custom/:id
PATCH  /api/admin/sources/custom/:id
PUT    /api/admin/series/:id/art  PUT    /api/admin/series/:id/meta
POST   /api/library/upload
POST   /api/admin/series/:id/logo/refresh
GET    /api/admin/title-logos/status
POST   /api/admin/title-logos/scan
GET    /api/admin/title-extraction/capabilities
GET    /api/admin/title-extraction/batch/status
POST   /api/admin/title-extraction/batch/run
POST   /api/admin/title-extraction/batch/cancel
GET    /api/admin/series/:id/title-extraction/cover
GET    /api/admin/series/:id/title-extraction
POST   /api/admin/series/:id/title-extraction
GET    /api/admin/series/:id/title-extraction/:jobId
DELETE /api/admin/series/:id/title-extraction/:jobId
GET    /api/admin/series/:id/title-extraction/:jobId/cover
GET    /api/admin/series/:id/title-extraction/:jobId/preview
GET    /api/admin/series/:id/title-extraction/:jobId/mask/baseline
PATCH  /api/admin/series/:id/title-extraction/:jobId/mask
POST   /api/admin/series/:id/title-extraction/:jobId/apply
POST   /api/admin/series/:id/hero/shuffle
PATCH  /api/admin/series/:id      DELETE /api/admin/series/:id
POST   /api/admin/series/:id/editions DELETE /api/admin/series/:id/edition
POST   /api/admin/series/bulk/hide
POST   /api/admin/series/bulk/auto-update
POST   /api/admin/series/bulk/chapters/delete
GET    /api/admin/series/bulk/chapters/delete
POST   /api/admin/series/bulk/chapters/delete/cancel
GET    /api/admin/series/:id/scanlators GET    /api/admin/scanlators
GET    /api/admin/blocked-chapters POST   /api/admin/blocked-chapters/purge {bookIds}
POST   /api/admin/series/:id/block-groups/preview {groups, selected?, numbers?}
POST   /api/admin/series/:id/block-groups {groups, selected?, bookIds?, numbers?}
POST   /api/admin/series/:id/sources DELETE /api/admin/series/:id/sources/:sourceId
GET    /api/admin/series/:id/sources/:sourceId/leftovers
POST   /api/admin/series/:id/sources/:sourceId/cleanup {confirmation}
POST   /api/admin/series/:id/main-source
POST   /api/admin/series/:id/attach-source
GET    /api/admin/series/:id/alt-titles POST   /api/admin/series/:id/alt-titles
DELETE /api/admin/series/:id/alt-titles/:norm
GET    /api/admin/libraries       POST   /api/admin/libraries
GET    /api/admin/libraries/preview
GET    /api/admin/libraries/folders
PATCH  /api/admin/libraries/:id   DELETE /api/admin/libraries/:id
POST   /api/admin/series/:id/library
POST   /api/admin/series/library
GET    /api/admin/library/writable
POST   /api/admin/series/:id/delete-files
POST   /api/admin/series/:id/forget
POST   /api/admin/series/:id/rename-folder
POST   /api/admin/series/:id/chapters/delete POST   /api/admin/series/:id/chapters/refetch
POST   /api/admin/series/:id/chapters/unlisted
POST   /api/admin/series/:id/chapters/keep-once
POST   /api/admin/series/:id/chapters/hide POST   /api/admin/series/:id/chapters/unhide
GET    /api/admin/series/:id/chapters/hidden
GET    /api/admin/series/:id/copy-pages
PUT    /api/admin/books/:id/meta POST   /api/admin/books/:id/confirm-short
POST   /api/admin/series/:id/restore
POST   /api/admin/series/:id/merge
GET    /api/admin/series/deleted
POST   /api/admin/series/:id/check
GET    /api/admin/series/:id/check
GET    /api/admin/series/:id/preferred-copies POST   /api/admin/series/:id/preferred-copies
GET    /api/admin/series/:id/numbering POST   /api/admin/series/:id/numbering
GET    /api/admin/art/overview    GET    /api/admin/art/candidates/:id
GET    /api/admin/comicvine/search
GET    /api/admin/series/:id/comicvine PUT    /api/admin/series/:id/comicvine
DELETE /api/admin/series/:id/comicvine
GET    /api/admin/series/:id/anilist   PATCH  /api/admin/series/:id/anilist
GET    /api/admin/series/:id/cover-candidates
POST   /api/admin/art/backfill    GET    /api/admin/art/backfill/status
POST   /api/admin/trackers/relink GET    /api/admin/trackers/relink/status
POST   /api/admin/import          POST   /api/admin/import/parse
GET    /api/admin/import/status
GET    /api/admin/import/batches  POST   /api/admin/import/batches
GET    /api/admin/import/batches/:id DELETE /api/admin/import/batches/:id
POST   /api/admin/import/batches/:id/resume
POST   /api/admin/import/batches/:id/run
PATCH  /api/admin/import/candidates/:cid
```

**Overview.** `GET /api/admin/stats` is what the admin header and Overview show: `libraries`, `seriesTotal`,
`booksTotal` (since v0.61.2, [#204](https://github.com/AngeloSha/uchiyomi/issues/204): every chapter across those
series, as each series' `booksCount` counts them), `members`, `cacheBytes`, `lastScan`, `backlog` {chapters, series},
`database` (`embedded` or `external`) and each
member's recent reading (`activity`). Since v0.55.4 ([#150](https://github.com/AngeloSha/uchiyomi/issues/150)) it also
answers `version`, the running version as the server's own package.json says it, or null when that cannot be read; the
foot of the admin list prints it. Whether a newer one exists is Health's `update` check (`GET /api/admin/health`), which
the page reads from its own copy of that answer: this route asks GitHub nothing.

**Libraries.** A library is declared on one or more folders under the library root (since v0.55.1, #148): `POST
/api/admin/libraries {name, paths, ageRating?, anilistLookup?}`, where `paths` is every folder it holds and `path` alone
still means one; `PATCH /api/admin/libraries/:id` takes the same fields, `paths` replacing the list whole, and
`members`. Each
folder is checked as `path` always was, the same folder twice is held once, and a folder belongs to one library at
most: **409** `duplicate` names the first folder another library holds (`path`) and that library (`library: {id,
name}`), and nothing is saved. `GET /api/admin/libraries` gives each library its `paths`, the first first -- the one
`path` names, and the only one a v0.55.0 server reads after a rollback -- then the rest by name; a PATCH of a library
that does not exist is **404** `not_found`. Every save moves the series it reaches in its own transaction: each series
that is not filed by hand (`POST /api/admin/series/:id/library`) and sits under a folder the library held before the
save or holds after it goes to the library holding the longest folder its own folder is in, across every library's
folders, or to the default library `lib`. `DELETE /api/admin/libraries/:id` also moves what the library holds by hand,
which is filed by hand nowhere after that: it goes where its folder says, and the folder rule takes it from then on.
All three answer `moved`, the number of series that changed library. `GET
/api/admin/libraries/preview?paths=…&paths=…` runs the same statement without saving and answers `{path, paths,
series, sample}` (the series an admin can see, and up to 20 of their titles), and **409** for a folder another library
holds; with `&id=` it is an edit of that library, counting what would leave it as well as what would come in. A folder
is matched by its name: `_` and `%` in it are not wildcards.

A library can carry reading defaults: `readerPrefs {mode?, spread?, pagedDirection?}` on `POST` and `PATCH
/api/admin/libraries` (null clears them), returned as `reader_prefs` on each row of `GET /api/admin/libraries`, and
as `libraryReader` on `GET /api/series/{id}` (for an admin also `library {id, name}`, the library the series is in).
The reader layers them under the source's and the series' own choices. There is no theme: that stays each reader's own,
and an unknown key (a theme among them) is dropped.

Since v0.55.8 ([#168](https://github.com/AngeloSha/uchiyomi/discussions/168)), `anilistLookup` defaults true and
`GET /api/admin/libraries` returns it as `anilist_lookup` on every row, including the default library. False prevents
automatic art lookup, title/id matching, reading-direction/type repair, the startup match check and scheduled
enrichment for series currently in that library. It writes no negative lookup cache entry and clears none of the art,
links, type or direction already stored; moving a series immediately makes the destination library's policy apply.
Explicit Admin Art, Relink, Check online matches, tracker import/sync and Discover actions remain available because
they are manual actions; clients should say that those actions may contact AniList.

**ComicVine as a library's provider** ([#508](https://github.com/AngeloSha/uchiyomi/issues/508)). `comicvineLookup` on
`POST` and `PATCH /api/admin/libraries`, `comicvine_lookup` on each row of the GET, false for every library until an
admin chooses it. A library has one automatic metadata provider at most: AniList (`anilist_lookup` true), ComicVine
(`comicvine_lookup` true) or none. `comicvineLookup: true` switches `anilist_lookup` off; `anilistLookup: true` switches
ComicVine off; sending both true is a **400** `one_provider`; `anilistLookup: false` alone (an older client's save)
leaves a ComicVine library as it is. A library that chooses ComicVine is looked up at once, in the background.

Nothing is sent to ComicVine unless a key is set: `comicvineApiKey` on `PATCH /api/admin/settings` (a string sets it,
`''` or null clears it), else the `COMICVINE_API_KEY` environment variable. The key is write-only: `GET
/api/admin/settings` answers `comicvine: {set, from}` (`from` is `settings`, `env` or null), and the audit log records
only `set` or `cleared`. With a key, the nightly repair's `details` step first looks up the series of the libraries that
chose ComicVine (at most `COMICVINE_LOOKUP_MAX`, default 150, a run; saving a key starts one such run at once): one volume search each, by the series' name without
bracketed asides, kept only when the volume is named as the series is and, when the series' name carries a year in
brackets (`Batman (2016)`), started that year -- two candidates left is no match. A match is stored as the series' link
(`series_comicvine`) and gives the series its volume's cover where its automatic cover is empty; a miss is asked again
after 30 days. This look runs whatever `fillDetails` says, as AniList's art lookups do. With `fillDetails` on, a linked
series in such a library that has no description of its own gets the volume's (stripped of HTML; English only), from
the stored link, with no further request. The client sends a generic `User-Agent: Uchiyomi`, makes one request at a
time at least a second apart, at most 180 per ComicVine resource an hour (ComicVine allows 200), rests a resource for an
hour after a 420, caches answers for a day and gives each request 15 seconds.

Edit details' ComicVine row: `GET /api/admin/comicvine/search?q=&year=` (up to 20 volumes `{id, name, aliases,
startYear, publisher, cover, thumb, issueCount, siteUrl, description}`, the ones that started in `year` first; **409**
`comicvine_not_configured` with no key, **429** `comicvine_rate_limited`, **502** `comicvine_bad_key` or
`comicvine_unavailable`). `GET /api/admin/series/:id/comicvine` answers `{configured, automatic, link, query, year}`
and sends nothing. `PUT /api/admin/series/:id/comicvine {volumeId}` links the series by hand, in any library (a manual
action, as Admin Art is for AniList); the automatic look leaves a hand-made link alone, and `volumeId: null` records
"none of these". `DELETE` unlinks it, takes back the cover the link gave where it still shows, and hands the series back
to the automatic look.

**Server settings.** `GET /api/admin/settings` is the one row: `server_name`, `allow_registration`,
`updater_hours`, `extension_hours`, `extension_auto_update`, `update_check`, `install_ping`, `install_ping_last`,
`cleanup_read`, `cleanup_read_days`, `backup_hour`, `scanlator_prefs`, `auto_follow_on_failure`,
`repair_enabled`, `source_prefs`, `group_upgrade`, `borrow_names`, `mangadex_langs`, `unstated_lang`,
`deleted_as_ghosts`, `update_smart` (since v0.61.0), `backup_enabled` and `backup_keep` (since v0.61.1),
`newMemberDefaults` (below), plus `extensions_configured` and `mangadex_available` (computed). `auto_follow_on_failure` defaults to true and
controls the bounded once-per-series-per-day source hunt after an ordinary scheduled-download failure, and (since
v0.80.0) the scout: in the background, a series whose sources cannot get its chapters -- cooling, refusing, broken, or
chapters at their retry cap, whoever started the download -- is looked for on the other installed sources, within
`SCOUT_SEARCHES_PER_HOUR`, and one that has them is followed (never made the main source). An interactive Add or Fetch
still never hunts while it runs. Since v0.81.0 Admin → Settings shows one switch, *Finish downloads on their own*, and
writes `finishDownloads` and `autoFollowOnFailure` together; the API still takes each on its own. `PATCH
/api/admin/settings` takes any subset of `serverName` (1–64 chars), `allowRegistration`, `updaterHours`
(1–168), `extensionHours` (1–168), `extensionAutoUpdate`, `updateCheck`, `installPing`, `cleanupRead`,
`cleanupReadDays` (0–3650; 0 is a value, "at the next run"), `backupHour` (0–23, the local hour of the nightly
backup — the pending timer is re-armed at once, so the change applies to the next run rather than the one
after; `GET /api/admin/tasks` shows the backup's `schedule` as `daily at HH:00` from the same column),
`backupEnabled` (since v0.61.1, the nightly backup, on by default: off skips the nightly run, the Tasks row says
`switched off · on demand`, and Run now still backs up), `backupKeep` (since v0.61.1, 1–365, how many backup runs are
kept; saving deletes nothing, the oldest beyond it go after the next backup; `backup_keep` reads `BACKUP_KEEP`, 14
unless set, until a number is saved),
`scanlatorPrefs` and `sourcePrefs` (both below), `groupUpgrade` (the repair's group upgrades, off by default),
`borrowNames` (chapter names from another source, off by default; switching it off clears the names it wrote),
`hideNoticeTypes` (notice chapters, below),
`deletedAsGhosts` (deliberate tombstones as ghosts, off by default; missing/rescan-missing evidence is excluded),
`autoFollowOnFailure`, `updateSmart` (since v0.61.0, Smart update checks, off by default: the SCHEDULED sweep
asks a series that has been quiet a long time less often — a seventh of its silence, never less than every three days,
or the update interval when that is longer — and every series at the usual interval while its next chapter is due by
its release radar or its sources list chapters this server lacks; Run now, Check now and everything else a person
starts ask at once, and the sweep's result and the Tasks row's `lastResult` gain `rested`, the series left for a
later sweep), and `repairEnabled` (the nightly library repair, on by
default — switching it off stops the schedule only, since nothing it does deletes, merges or renumbers
anything). Since v0.52.0 it also takes `mangadexLangs` and `unstatedLang`: `mangadexLangs` is the MangaDex
languages besides English to switch on, replaced whole, as app codes from `mangadex_available` (every language
MangaDex is offered in, English first; MangaDex's own `es-la`, `pt-br`, `zh`, `zh-hk` are read as `es-419`, `pt-BR`,
`zh-Hans`, `zh-Hant`). It is applied at once: each language turned on is registered as its own source, each turned
off is unregistered, and its series keep their chapters and read as frozen on the Health page until it is back.
English is always on and is refused (**400** `english_always_on`), as is a code MangaDex is not offered in (**400**
`unknown_language`); a change is audited as `settings.mangadex_langs` `{from, to}`. `unstatedLang` is the language
of sources and series that do not say which they are in (English by default, `unstated_lang` on GET): a source is
followed for a series automatically only when both are in the same language. Any one language is accepted and
normalised (`pt-br` is `pt-BR`); `all`, `other` or an empty string is a **400** `unknown_language`. Each field is
written on its own, an out-of-range value is a **400** and nothing is written, and
the audit row `settings.update` carries the body. The admin console's settings pages send one
row per PATCH as each row is changed (the read-chapter confirmation carries the day count with the switch).

**New-member defaults** ([#208](https://github.com/AngeloSha/uchiyomi/issues/208); **Admin → Members → When someone
signs up**) are what an account the server makes by itself starts with: a sign-up (`POST /auth/register`), or a first
sign-in through the provider with `OIDC_ALLOW_SIGNUP`, in SSO-only mode too. `PATCH /api/admin/settings
{newMemberDefaults}` takes a member's own fields from `PATCH /api/admin/users/:id`, with their meanings, each on its own:
`libraries` (`null`, the default: every library, including ones added later; a list: exactly these; `[]`: none),
`maxAgeRating` (0–18; `null`, the default: no limit) and `perms` (`{canDownload: false}` denies downloads; `{}`, the
default, allows them). A library id no library has is dropped, and a library removed later leaves the list: a list left
empty means none, never every library. GET answers the same object. The account is made with them, in the transaction
that makes it, and a default that cannot be read makes no account. They are not for the accounts an admin chooses: the
first admin (`POST /api/setup`, or SSO-only mode's first sign-in), one made by `POST /api/admin/users`, and the desktop
app's own all start with everything. An account the provider makes an admin (`OIDC_ADMIN_GROUP`) carries them too:
unrestricted while it is an admin, it has them the day the group sync makes it a member. Saving them changes no account
that exists.

**Notification targets** (since v0.43.0, Admin → Settings → Notifications) are where notices go besides web
push: `webhook` (a JSON POST `{event, title, message, count, series: [{id, title, added}]}`, optional
`Authorization: Bearer`), `home_assistant` (`{title, message}` to `/api/services/<domain>/<service>` on the
stored origin, rebuilt from a `service` that must match `domain.service` in lower case, digits and `_`),
`ntfy` (the message as text to `<server>/<topic>`, the title in a `Title` header) and `discord` (`{content}`
with mentions switched off). `POST /api/admin/notify-targets` takes `kind`, `name` and what the kind needs
(`url`, `token`, `topic`, `service`) plus `events` (`new_chapters`, `health`; both by default), `template`
(`{count}`, `{series}`, `{list}`; blank is "{count} new chapters in {series}"), `userId` (aim it at one person:
only their favourites, and health notices only if they are an admin), `includeAdult` (name series from 18+
libraries in the digest; `false` by default, like an OPDS link's and an API token's `showAdult` — a target
aimed at a person is bounded by that person's libraries and age cap whatever it says) and `enabled`. Addresses
and tokens are encrypted under a key of their own and **never come back**: every answer is the `NotifyTarget`
shape, whose `target` is scheme and host only; changing one means sending it again in a `PATCH`, and `hasToken`
says whether one is stored. **A stored credential never follows the address to another host**: a `PATCH` whose
`url` lands on another origin is refused with `reenter_token` (a token is stored and none was sent) or, for
ntfy, `reenter_topic`, so re-pointing a target and pressing Test cannot read back a secret; a path change on
the same origin keeps them. The `notify.target.update` audit row carries the new host when the address changed. Private addresses are allowed on purpose (a Home Assistant lives on the LAN); `http(s)` only, no
`user:password@`, and cloud-metadata addresses (169.254.0.0/16, `fe80::/10`, `fd00:ec2::254`,
100.100.100.200, `metadata.google.internal`, `metadata.goog`) are refused at save AND on every DNS answer at
send time, as is this server's own port on loopback or at its own `PUBLIC_ORIGIN`; a redirect is never
followed. Every refusal is a fixed `{error, message}` (`bad_url`,
`blocked_address`, `self_target`, `token_required`, `bad_token`, `bad_service`, `bad_topic`, `bad_discord_url`,
`unknown_user`, `reenter_all`, `reenter_token`, `reenter_topic`) that never repeats what was typed. `POST /api/admin/notify-targets/:id/test`
sends one test message to a SAVED target (an address in the body is ignored), five a minute per admin, and
answers `{ok, status, reason}` with `reason` one of `ok`, `timeout`, `refused`, `dns`, `tls`, `unreachable`,
`unauthorized`, `not_found`, `rate_limited`, `server_error`, `bad_response`, `redirect`, `blocked`,
`secret_unreadable` — never the target's own answer. New chapters go out ONCE per sweep — the scheduled one,
or **Run now** on it (`POST /api/admin/tasks/update/run`) — after it finishes, as one digest per target, and
not at all when nothing landed (a series' own **Check now** sends nothing); health notices go wherever the admins' web
push goes, whether or not push is configured. A delivery is retried once on a network error, a 429 or a 5xx,
never on another 4xx; after 10 consecutive failures the target is switched off and the admins are told once.
The audit rows `notify.target.create` / `.update` / `.delete` / `.test` carry ids, names, the host and the
names of the fields changed — never an address or a token.

The bulk importer's body takes `titles`, `autoUpdate`, `chapterCount` and `chapterFrom`, with the same
meaning as on `/api/sources/add` (`chapterFrom: "newest"` takes the latest N and floors the series; the
importer accepts `oldest` and `newest` only — `none` is the add dialog's).

**Reviewable import** (`/api/admin/import/batches*`, `/api/admin/import/candidates/:cid`) is the same idea
with a match-review step in between, and is what the admin UI uses — the plain importer above adds the
first cross-source hit with no review and stays for scripted callers. `POST .../batches` takes the same
`dataUrl`/`mangadexList`/`titles` intake as `/api/admin/import/parse`, starts matching in the background
(one batch resolves at a time server-wide) and returns `{batchId, total, truncated, skippedNovels, leftOver}`. It
searches at most 500 titles; since v0.51.0 the titles the library already holds are kept as skipped rows and
do not count toward them, so `total` can be more than 500, and `truncated` says more titles not owned
remained, which importing the same list again picks up once these are in. Since v0.105.0 `leftOver` says how
many (null when not counted: a batch from before, or a tracker read that stopped at its own cap), a title skipped
in an earlier import of the list starts skipped and does not count either (remembered by its tracker id, else its
title, until a pick un-skips it), and a tracker row whose entry a series here is already linked to (by a person or
the check) is that series: owned at intake, and `status: already` at `/run` rather than a second copy. A
fourth intake, `{origin: 'tracker', tracker: 'anilist' | 'myanimelist' | 'kitsu', statuses?: ('reading' |
'plan_to_read' | 'completed' | 'on_hold' | 'dropped')[]}`, reads the requesting admin's OWN connected
account (the connection `GET /api/trackers` shows for them, never another member's; `statuses` defaults to
reading + plan_to_read) — up to 2001 entries since v0.105.0 (501 before), of which the batch keeps the first 500 not
owned (`truncated` when the read hit the cap or more came after them); light novels are dropped and counted as `skippedNovels` — both figures are also stored on the batch
row, as `skippedNovels` and `truncated` on every batch `GET` returns; entries are deduped by their id and
by the normalised form of every name they go by, and each row carries `tracker`, `external_id`,
`alt_titles` (romaji and synonyms, at most three, never an abbreviation whose normalised form is shorter
than five characters — "AoT", "SnK", "MHA" — since such a term contains-matches almost any title) and
`progress`. The resolve pass searches the English search title on every source first, then the first
alternate on every source, and so on, so an exact hit for the title on a later source beats a weaker hit
for an alternate on an earlier one; a row matched under an alternate records it as `matched_via`. A
tracker row whose title the library already holds (under the search title or any alt — `matched_via` says
which alt, when one did) is linked at intake, for the requesting admin, and starts `decision: skip`,
`status: already`; a series that is deleted (`deleted_at`) never counts as held, for any intake, so such a
title resolves and `/run` puts the same series back — whereas a title merged into another **is** held,
under its survivor's id (since v0.37.0): the row reads `already`, and the tracker link and floor land on
the series that holds the chapters, not on the absorbed row. Merging is transitive — a title absorbed two
merges ago is re-pointed at the final survivor in the same transaction as the second merge — so a backup or
tracker entry with that spelling still reads `already` rather than being re-added via another source (a
survivor hidden since is the deleted case above under another name). Its errors: **404**
`not_connected` (no enabled connection to that tracker), **422** `token_expired` (the connection's
`expires_at` has passed: the service is not called, the connection stays enabled, and `last_error` on it
reads `the access token has expired -- reconnect to resume syncing`, the sentence a push leaves), **422**
`tracker_rejected` (the service refused the saved token; the connection is disabled with the same sentence
a rejected push leaves — 422 rather than 401 because a 401 is retried after a session refresh and would
then read `not_connected`; the same code, without disabling, when the stored token cannot be unsealed),
**502** `tracker_unavailable` (no answer; nothing changed — a 400 or a 403 from the service never disables
anything: only a 401, or AniList's "Invalid token" 400, is a verdict on the token).
Since v0.108.0 (#433) every intake also takes `markRead: true` — the page's **Mark chapters I've read**, off when
omitted, so a script that does not send it imports titles alone, as before; a `continueFrom` batch keeps the choice of
the one it continues. It marks what each row says was read, for the requesting admin: the chapters a backup has marked
read (BackupManga's chapters; a chapter's page is not read, since two sources page one chapter differently) and every
chapter at or below the highest progress its trackers give, a provider named twice with two different entries giving
none — at intake for a title already in the library, at `/run` once a series is added or found. Each number is
authorised as the series page's own read ticks are: a number the series holds is marked on its chapter (tombstones
included), one its sources list and this server does not hold is a `listing_progress` mark with `source: 'import'`
that becomes a read chapter when it lands, and any other number is skipped. Nothing is marked unread, a chapter already
read is left as it is, no `reading_events` row is written and nothing is pushed to a tracker; each read is stamped just
before its file's mtime (never later than now), so the read-chapter cleanup never takes it for a read of this server's
copy. A file holding a range is marked only once the tracker's number reaches its last chapter, and a series numbered by
posting order or by its chapter titles, or with a renumber pending, is left alone: its numbers are not another app's.
`GET .../batches/:id` polls `{batch, items}` — each item's `decision` is `unresolved | auto | manual | skip`
and, once the batch leaves `resolving`, an `unresolved` row means "no match found" rather than "not looked
at yet"; a tracker row reads `linked: true` when a `series_trackers` row carries its id (read live, not
remembered). The batch carries `mark_read`; each item `read_to` (the highest chapter its backup has marked read, null
when none — the read set itself stays on the server) and `marked_read` (how many chapters this import marked read for
the row). A row's
`confidence` is `same_source` only when the backup entry's own Mihon source is installed here (a Suwayomi
extension) and a hit's extension-relative path equals the url the backup stored -- Mihon's identity for a
manga, which survives a retitle -- otherwise `exact | contains | fuzzy` from the title alone; a title with no
confident hit anywhere stays `unresolved`, and the first search result is never taken. `PATCH
/api/admin/import/candidates/:cid` accepts `{decision:'manual', source, sourceId, title, coverUrl?}` to
override a pick — this clears `matched_via`, since a hand-picked match was found by nobody's alternate —
`{decision:'skip'}`, or `{decision:'auto'}` to restore the resolve pass's own suggestion after an override
(`matched_via` is left as it is, so an auto → manual → auto detour loses the note); skipping the last open
row of a batch a run has been through closes the batch (`done`).
`POST .../batches/:id/run` takes `{candidateIds?, autoUpdate?}` — with `candidateIds` it adds only those
rows (a skipped or still-unresolved id is silently left out rather than erroring; an entry that is not a
uuid, or more than 500 of them, is **400** `bad_request`), omitted means every eligible row in the batch.
Each row's `status` afterwards is `added`, `already` (the library has the title — the same folder, or the
same title from another source under a spelling the up-front `in_library` check missed) or the add's error
code (`no_title`, `no_chapters`, `disabled`, `blocked`, `undownloadable`, `disk_full`, `bad_request`, `error`);
`already` counts under the batch's `already`, an error code under `failed`. On a `markRead` batch a row that ends
`added` or `already` is marked as described above, counted in its `marked_read`. A tracker row that ends `added`
or `already` is linked to its tracker entry (`series_trackers`, `linked_by` = **the account whose list was
read**, the batch's `user_id` — batches are shared between admins, and whoever calls `/run`, the link and
the floor are the owner's; the caller appears only in the `import.batch.run` audit row, whose `detail`
carries `owner`) and the owner's `tracker_progress` for it is set to the entry's `progress` with
`pushed_at` NULL — set, not raised: every read of the list replaces the floor with the tracker's current
number and clears the stamp, whatever this app had pushed before, so re-reading the list is how a downward
correction made on the tracker reaches this app. A push then goes out once the local count **exceeds** the
floor; equal to an unstamped floor is skipped quietly (the tracker already holds that number, and a push
would say `CURRENT` over a `COMPLETED` entry), equal to a stamped one — a number this app sent — still
pushes. A `progress` of 0 seeds nothing. Every add is
"nothing yet": the
series is created and followed, no chapter is downloaded, matching the bulk-select UI's promise that "Import
selected" only moves titles into the library. Safe to call again later on the same batch — a row already
imported is never re-added, which is how importing the matched rows now and the rest (found by hand
afterwards) later both work; the batch state reads `review`, not `done`, while anything importable is still
waiting; the flip to `importing` is one conditional UPDATE, so two simultaneous calls import once (the other
answers **409** `busy`). `DELETE .../batches/:id` discards a batch outright and stops a resolve or add loop
still running for it before its next row; no batch is ever written as `cancelled`. A batch left `resolving`
by a server restart reads back with `stale: true`; `POST .../batches/:id/resume` restarts matching for
whatever is still unresolved (the progress counter restarts from the rows already settled) and takes the
one-batch guard before looking the batch up, so a `/resume` and a `POST .../batches` at the same instant
start one loop (the other answers **409** `busy`). One left `importing` by a restart is handed back on the
next GET -- `review` with its unreached rows still ready, or `done` when every row had been processed; a
`review` batch a run has been through with nothing left waiting (every remaining row skipped) is closed to
`done` on GET as well, while one nothing was ever imported through (every title already owned) stays
`review`. `GET /api/admin/import/batches` lists every batch newest first (`{content: [{id, origin, tracker,
state, total, resolved, added, already, failed, skippedNovels, truncated, leftOver, created_at, updated_at, stale}]}`,
no rows; `tracker` names the service a tracker batch was read from, null otherwise; `skippedNovels` (the
novels a tracker read dropped, 0 for the other origins) and `truncated` (the intake kept 500 of a longer
list, or the tracker read hit its cap) are the intake's own answer, kept on the row so a later view of the
batch — `GET .../batches/:id` carries them on `batch` too — still shows them; `stale` as on the single
GET, so the "Open imports" card can call an interrupted batch interrupted rather than matching); a batch is
swept seven days after it last changed once `done`, thirty days while still open. A batch or candidate id
that is not a uuid answers **404**. A gzipped backup that inflates past 256 MB (no real one does) is
**422** `parse_failed` like any unreadable file.

**Scanlation groups.** When a source lists the same chapter from more than one group (MangaDex does, and
so do extension sources that carry Mihon's scanlator column), the server keeps one file per number and the
choice is made by the release preferences: `{priority: [...], blocked: [...], patienceDays}`, group names
compared case-insensitively with spaces and punctuation ignored. The server-wide set is
`scanlator_prefs` on `GET /api/admin/settings`, written whole through `PATCH /api/admin/settings
{scanlatorPrefs}` (`priority` up to 50 names, `blocked` up to 200, `patienceDays` an integer 0–30 or
`null`; the default is nothing ranked, nothing blocked, two days). A series can carry its own through
`PATCH /api/admin/series/:id`, whose body is now `{autoUpdate?, scanlatorPrefs?, sourcePrefs?, borrowNames?, lang?, chapterFloor?, hideNotices?}` — at least one, no other
fields, each written on its own, and `scanlatorPrefs: null` clears the series' set. The two merge:
**blocked is the union**, a series **priority replaces** the global list, and a series `patienceDays` of
`null` **falls back** to the global one. A copy whose known groups are all blocked is dropped before the
choice is made — a joint release survives while any group on it is unblocked, a copy naming no group is
never blocked — so a number that only blocked groups have released is absent from the list altogether:
neither fetched nor counted as missing. A series only ever *waits* for a group when its effective priority
list is non-empty: with none, the best available copy is taken at once, so a series from a source that
names no groups is never held.

Since v0.55.8 a preference save and the stored-listing replacement are atomic. Each affected series is rebuilt from
all stored copies with the effective global/per-series preferences, source priority, follow order and the same release
chooser used by a fresh check; title, date, scanlator, source, source id, copy order and status change together. The
visible status may be `blocked`, while `series_listing.unblocked_status` retains the calculated natural `available`,
`held` or `covered` state so an unblock restores it faithfully (a legacy blocked row starts conservatively as `held`
until refreshed). A series-row lock then transaction advisory lock serializes replacement; a global change locks the
settings row and processes series ids in sorted order. Effective preferences are re-read after the lock. If any
reapplication fails, the preference rolls back and the route answers **503** `blocklist_apply_failed`.

The same effective block applies to ordinary Fetch, archive fallback, partial repair and same-release rotation. Only
a copy explicitly pinned by a user action may override it; a pinned download receives no fallback. Ordinary automatic
fallback may try followed copies that pass the rules, but a 403/429 refusal never falls back or starts a source hunt.

**Source order** (since v0.47.0, from #93). When a series follows more than one source, the copy of a number
it does not have yet is taken from the highest-ranked source that lists it. The order ranks **below** the
release preferences and the hosted-before-external rule, so it decides only between copies those call equal —
the choice the follow order used to make alone, where the primary won every tie. The server-wide order is
`source_prefs` on `GET /api/admin/settings`, `{priority: [...]}`, written whole through `PATCH
/api/admin/settings {sourcePrefs}`; a series can carry its own through `PATCH /api/admin/series/:id
{sourcePrefs}`, which **replaces** the server's for that series rather than merging, and `null` or an empty
`priority` clears it. Ids are kept as given — trimmed, de-duplicated, at most 100, anything outside letters,
digits and `_ . : -` dropped — whether or not that source is loaded right now, so an order saved while the
extension engine restarts keeps its extensions. A source the order does not name ranks below every one it
does, in the series' follow order. It never replaces a chapter already held.

`GET /api/admin/series/:id/scanlators` is what the series page's editor reads: `{checkedAt, prefs, global,
effective: {priority, blocked, patienceDays}, groups: [GroupStat & {listed}]}`, the groups gathered from the
live files on disk, from every copy in the listing the updater persisted at the last check (primary and
followed sources alike — never from the sources themselves on a page open, so `checkedAt` is how old the
figures are), and from the names already in the preferences (so a blocked group that has vanished from the
listing can still be unblocked — as a row of zeros), sorted by `onDisk + listed` and then by name. Each entry
carries exactly the figures `GET /api/series/:id/groups` answers (one aggregator over the same rows, so the
editor is the panel with buttons); `listed` is kept and equals `releases`.

`GET /api/admin/scanlators` is the library-wide version the Settings page's group picker reads:
`{content: [{name, onDisk, listed, series}]}`, every group this server knows of, busiest first — the names
gathered from the files on disk and from the persisted listings of every source (not from the sources
themselves; this is one call for the whole library), merged by the same group equality the release rules
use, `series` counting the series the group appears on. Memoised for 30 seconds.

**Deleting a chapter from the server, and fetching it again.** The series-wide delete/refetch controls below are admin
actions on chosen chapters; the narrower `POST /api/books/:id/refetch` described under Library is available to a
member who may download and restores only that tombstone, onto its own row. All touch the download directory
only: a chapter the scanner found in the read library is never
touched (`owned: false` on the Book), on the same footing as the read-chapter cleanup. Neither takes a
typed confirmation; the client confirms with the count.
`POST /api/admin/series/:id/chapters/delete {bookIds[]}` (1–500) deletes the files and keeps the rows as
tombstones with `pruned_reason = 'deleted'`, so reading history survives and the updater does not re-download them;
the cover moves to the
lowest live chapter. A chapter somebody has a bookmark in is skipped (`bookmarked`), as the cleanup skips
it: a bookmark names a page inside the file. A chapter whose file *and* folder are missing is skipped
(`unlink_failed`) rather than marked — that is the download volume not being mounted, not a deleted
chapter — and so is one the server may not look at (EACCES, an I/O error), whose file may well be on disk.
The bulk delete's crash recovery leaves such a chapter live as well (`interrupted_unreadable` in its
`chapterSkips`). It answers `{ok, applied, bytes, skipped: [{id, reason}]}` with `reason` one of `not_found`,
`not_owned`, `already_pruned`, `bookmarked`, `outside_root`, `unlink_failed`, or **409** `refused` (with
`message` and `fix`) when the download directory is not writable.

**Hiding a chapter number from a series** (since v0.76.0, #240 rebuilt to hide only). For a chapter a source lists that is
not part of the work -- a stray 0.5 from an unrelated title -- which no source-side action takes away.
`POST /api/admin/series/:id/chapters/hide {numbers[]}` (1–500, effective numbers, as the series page shows them) hides
them from the series for every viewer: left out of the chapter list and its missing-chapter rows, next and previous,
Continue reading, the unread counts, Updates, history, OPDS, the Komga-compatible API and what the trackers are told;
neither held nor missing for Health, the repair and Find missing chapters; and never downloaded -- not by the sweep,
Check for new chapters, Fetch newest or the slow archive, and `POST /api/sources/fetch` skips one as `hidden`. A download
queued before the hide stops before it asks the source. **Nothing is deleted**: no file, no chapter row and no reading
progress, and the read-chapter cleanup and Fix everything leave such a chapter's file alone. A file holding a range of
chapters is never hidden by one number. It answers `{ok, hidden}`, the numbers this call hid (one hidden already is
not hidden twice), or **409** `merged` for a series merged into another. `GET /api/admin/series/:id/chapters/hidden`
lists `{content: [{number, onServer, listed, title}]}`, and `POST /api/admin/series/:id/chapters/unhide {numbers[]}` or
`{all: true}` shows them again at once (`{ok, restored}`). A merge carries the absorbed series' hidden numbers to the
survivor; a renumber moves each with its post, as read marks move. The series DTO carries `hiddenChapters`, the count,
for an admin. Audit lines `series.chapters_hide` and `series.chapters_unhide`.

`GET /api/admin/series/:id/copy-pages?source=&chapter=` answers `{count}`, the number of pages one copy of a chapter has on
its source, and `GET /img/series/:id/copy-page?source=&chapter=&i=` is one page of it, by index (original bytes,
`cache-control: private, no-store`): the side-by-side compare before a *Replace* (since v0.71.0, #241). Both are an
admin's by the API's rule -- the image route takes a signed-in session or an API token with the admin scope, never an
OPDS token or an admin's read token (**403**). The copy is named by its source and the source's own chapter id and must
be one this series' listing holds (**404** `not_listed` otherwise), so a made-up id never reaches a source, of a series
the admin may see (a hidden or merged series is **404**); a disabled source is **403**, one in a cooldown **429**.
`POST /api/admin/series/:id/chapters/refetch {bookIds?[], picks?[]}` (at least one, at most 300 combined)
downloads the chapters again as the copy the release rules choose *now* — after a change of priority, or a follow, that may be another group's —
onto the **same rows**, so progress stays attached. Only a row under the download folder (`not_owned`
otherwise — a read-library chapter is not Uchiyomi's to re-fetch, so a *Delete files* tombstone there has no
way back but a hand copy) at exactly the path the downloader writes (`Chapter <n>.cbz` in the series
folder; `not_ours` otherwise) is eligible, because only that path lands back on the same row. This is also
the only path back for a tombstoned chapter below a series' `chapter_floor`, which the sweep never wants
and *Fetch newest* takes only if it is the newest listed. The listing is refreshed first, as for `POST /api/sources/fetch`, so the copy is the
one the rules choose *now*, with the same `not_listed` / `blocked_group` / `other_language` / `source_unavailable` (including
a source the series no longer follows) / `cooldown` skips; the old file is set aside until
the new one lands and put back if the download fails, so a failed re-download never costs the chapter that
was there. A chapter the cleanup deleted is eligible: this is how it comes back. Answers
`{ok, started, folder, total, skipped}`, **409** `nothing_to_fetch` / `busy` / `refused` as above.
`picks: [{bookId, source, sourceId}]` replaces a row's file with *one named copy* out of the number's
versions instead of the rules' choice ("this chapter, but group B's version"): the row's number selects
the listing row, the pick selects the copy in it (`not_listed` when none matches), and as on
`POST /api/sources/fetch` a pick ignores the group rules including the blocklist — an explicit choice. A row
named in both lists is fetched as its pick, a second pick for the same row is skipped as `duplicate`; the
audit line carries `picks`.

**Removing a series, and what each step keeps.** `DELETE /api/admin/series/:id` hides: `deleted_at` is set,
the tracker link dropped, and every chapter row, file, progress row, favourite and rating stays; **400**
`already_deleted` for a hidden one, **400** `merged` for a series merged into another (a merge is one-way —
there is no un-merge, and the absorbed row can neither be hidden nor have its files deleted; see
`/merge`). `POST /api/admin/series/:id/restore` undoes it. `POST /api/admin/series/bulk/hide {ids: [...]}`
(since v0.37.0; 1 to 500 ids of 1–64 characters, duplicates once) is that same single delete once per id —
the Library page's *Remove from library* over a selection — and **only** that: it never touches files. It
answers `{ok: true, hidden, skipped: [{id, reason}]}` with `reason` one of `merged`, `already_hidden`,
`not_found`; an id that cannot be hidden is skipped with its reason and the rest still apply. One
`series.delete` audit row per hidden series, carrying `{id, title, books}`, exactly as the single route
writes it, nothing for skipped ids; **400** `bad_request` *Which series should be removed?* for a body that
is not `ids`. `GET /api/admin/series/deleted` lists the hidden ones, newest first, and since v0.37.0 each row
carries `live_books` and `pruned_books` (counted from the chapter rows; `books_count` is the scan's figure
and may be stale) — `live_books === 0 && pruned_books > 0` is how the panel knows the files are already gone.

**Monitor, Unmonitor and Delete chapters over a selection.** `POST /api/admin/series/bulk/auto-update {seriesIds,
autoUpdate}` (1 to 500 ids, duplicates once) sets `lib_series.auto_update` — the series' *Auto-update new chapters*,
`PATCH /api/admin/series/:id {autoUpdate}` — for each. An unmonitored series gets no new chapter searched for or
downloaded by anything unattended: the sweep, its partial-chapter pass, the nightly repair's failures, short-chapter
and gap steps, Fix everything and the slow archive (whose queue entry waits where it is). *Check now*, *Fetch*,
*Fetch again* and *Fill now* on the series still work. It answers `{ok: true, applied, autoUpdate, skipped: [{id,
reason}]}`, `reason` one of `not_found`, `hidden`, `merged`; one `series.settings` audit row per series.

`POST /api/admin/series/bulk/chapters/delete {seriesIds, pause?}` now claims a detached persisted run and answers
**202** `{ok, runId, total}` before file work. Only one may be active (**409** `bulk_delete_busy`). The worker applies
the series page's *Remove chapters* over every live download-root chapter except the cover (`cover_book_id`, else the
lowest owned chapter); it keeps manual files and bookmarks, and it keeps every row and everyone's progress. **Deleting
a chapter somebody is reading can still lose their position in that file.** This is not *Delete files*, which takes
the whole folder from every root and stays behind its typed confirm. `pause` defaults true and unmonitors a series only
after at least one file was deleted.

The worker claims the shared folder lock before awaited work and holds it through unlinking, optional unmonitoring and
the audit. It rechecks hidden, merged, busy and ownership state when that series executes. `GET` on the same path,
optionally `?runId=<uuid>`, returns `{run}` with `status` (`running`, `done`, `cancelled`, `failed`, `interrupted`),
timestamps, `cancelRequested`, `pause`, `total`, `done`, `summary`, `results`, `current` and `error`. While a series is
in progress, `current` persists its id/title, total and processed chapter counts, chapters and bytes removed, files kept,
pause state and chapter-level skip counts; it is `null` between series and after a settled run. Each result carries
`outcome`, chapters, bytes, kept files, pause state, chapter-level skip counts and a stable reason (`not_found`,
`hidden`, `merged`, `busy`, `nothing_to_delete`, `refused`, `cancelled` or `failed`). Browser reloads and proxy
timeouts can therefore rejoin rather than retry a destructive request. An active row left by a stopped server becomes
`interrupted` at boot. A per-chapter intent journal lets that startup pass distinguish an unlink that completed from one
that did not; it reconciles database tombstones without repeating destructive filesystem work. `POST
/api/admin/series/bulk/chapters/delete/cancel {runId?}` records a cancellation request, observed between series and
never during unlinking.

The v0.55.8 database changes behind these contracts are additive: `libraries.anilist_lookup`,
`series_listing.unblocked_status`, the persisted `admin_bulk_delete_runs.current` progress snapshot, and the
`admin_bulk_delete_items` recovery journal. `lib_books.pruned_reason` remains
the existing text column and gains the `rescan_missing` provenance value plus the audited legacy backfill described
above. Rolling the application back does not require dropping any of them; an older build simply does not name them.

`POST /api/admin/series/:id/delete-files {confirm, gone?}` — `confirm` is the series' title, compared through the
fold described under *Typing a title to confirm* below (**400** `confirm_mismatch` otherwise) — is the
irreversible step and only ever after the hide: it removes the series'
chapter files from every root it occupies (the read library included, which is why it takes the typed
title) and keeps every row. Since v0.37.0 each row whose file it actually removed is marked
pruned with `pruned_reason = 'deleted'` — the same tombstone `chapters/delete` and the cleanup leave — so a
restore afterwards lists those chapters as `pruned` (*Deleted from the server*, where `chapters/refetch`
brings one back onto the same row — for the rows under the download folder; a read-library row is
`not_owned` there and its file is the admin's to put back) instead of as openable chapters that 404, the updater's have-set keeps
counting them as held, and `files` in the answer `{ok, files, bytes, unchecked, gone, unproven}` counts real unlinks,
not rows (a second call reports 0). A row whose file is already absent is reconciled only when the root is provably
mounted — `stat(root)` works, at least one chapter file of any series is present under it (a present folder
is not proof: the downloader `mkdir -p`s series folders on a bare mount point), and no more than 90 % of
what was looked at is absent, the verify task's own rule; up to 200 other series' live rows on the root are
stat'ed when none of this series' own is present. Under that proof a live row with no file is marked
`pruned_reason = 'deleted'` and a `'missing'` tombstone becomes `'deleted'`; on an unproven root every row
is left as it was, so an unmounted share leaves live rows, which Forget refuses on. `files` still counts
unlinks only, so a series whose folder was removed by hand answers `files: 0` with `gone` counting the rows it
marked, and its Removed row then offers Forget (`live_books` 0). Since v0.95.0 (#328) the rows left live on an
unproven root are counted in `unproven`, and the same call again with `gone: true` — the admin's word that they
deleted or moved those files — marks them without the proof, except on a root that cannot be opened or opens
empty (what a share that is not mounted looks like), which refuses **409** with *Mount it, then try again.* Delete files on a merge survivor also removes the folders of the rows
merged into it, and every folder is resolved on every root before anything is unlinked. Only a file that is
not there (ENOENT) is absent: one the server may not look at (EACCES from a folder's mode bits, an I/O error)
is neither removed nor marked, its row stays live, the answer counts it in `unchecked`, and a root holding
one keeps the series folder. It refuses,
**409** `refused` `{message, fix}`, rather than half-applying: the series is not hidden yet, it has no
chapter rows on any root (*That series has no files on disk.*), a folder resolves outside the library, a root
is not there at all, or a root that still holds one of its files is not writable (`PUID`/`PGID` unset; `fix` names
it). A root the files have already left need not be writable (since v0.95.0, #328): nothing is written there, and
its folder, if one is left, stays. Nothing here deletes a series row or a chapter
row: `read_progress.book_id` is `ON DELETE RESTRICT` on purpose. The one route that does is the third step
below.

**Forget: Remove → Delete files → Forget.** `POST /api/admin/series/:id/forget {confirm}` (since v0.38.0;
`confirm` is the series' title, compared through the same fold — **400** `confirm_mismatch`
*Type the series title to confirm — typography does not have to match.* otherwise, **400** `bad_request` without a
body) is the only call that hard-deletes a
series row. It erases every member's progress, reading events, bookmarks, notes, ratings, favourites, tracker
floors and collection entries on it, so stats, streaks, the leaderboard and Wrapped change retroactively, and
answers `{ok: true, books, absorbed, users}` — chapter rows erased, series rows that had been merged into
this one and went with it, and distinct members who lose history: progress, reading events, bookmarks,
notes, favourites, ratings, collection entries, or a tracker floor that is erased rather than carried to a
merge survivor (opening the series page, the NEW-badge counter, does not count). Rows the series absorbed
by merge are forgotten with it in the same transaction (leaving them would flip them live: `merged_into` is `ON DELETE
SET NULL`). History on chapters that moved to a merge survivor is kept under the survivor: every per-user
table is re-pointed to the chapter's current series first, deletes are keyed on the chapter ids this series
actually owns, and if a progress row or bookmark on another series' chapter is still filed here after that
the whole transaction rolls back — **409** `refused` `stranded`, nothing changed. It refuses, **409**
`refused` `{message, fix}`, in exactly four other cases: `live`, while the series is still in the library
(*Remove the series first. Forgetting it is a third, separate step.*, fix *Admin → Libraries → Remove, then
Delete files, then Forget.*); `live_books`, while any chapter row still claims a file (*N chapter row(s)
still claim(s) a file on disk. Delete the files first, or the next scan brings the series back under a new
id with none of its history.*, fix *Delete files, then Forget.*); `missing_files`, only for a root that
cannot be stat'ed (*<root> is not there right now, so nothing can be checked against it.*, fix *Mount the
library and delete the files first.*); and `folder_present`, while the folder still holds chapters under
any root (*The folder "…" still holds chapters under <root>. Forgetting the series now would only have the
next scan bring it back under a new id, with none of its history.*, fix *Delete files first, or remove the
folder by hand and rescan.* — an empty folder does not refuse, since the scanner never turns one into a
series). A `'missing'` tombstone from the verify task does not refuse: nothing in Uchiyomi marks a chapter
row whose file it cannot see — verify refuses a root with no present file, and Delete files reconciles only
under the same proof — so an unmounted share leaves every row live and the `live_books` refusal is what
stops it, whereas a `'missing'` mark means verify proved the root was mounted and the file was not on it.
There is no Put back. Audit row
`series.forget {id, title, folder, books, absorbed, absorbedIds, users, rowsByTable}`. Since the same
release, a merge also carries **bookmarks** to the survivor (they used to keep the absorbed id) and the
tracker floor keeps the higher of the two counts, so a merge made now never leaves history for Forget to
strand.

**Typing a title to confirm (since v0.42.0).** `delete-files` and `forget` both take the series' title in
`confirm`, and since v0.42.0 the two sides are compared through one fold rather than byte for byte. In
order: a bounded set of HTML entities is decoded once (`&amp;`, `&#39;`, `&#x2019;` — one layer only, so
`&amp;quot;` stays `&quot;`); the string is NFKC-normalised; curly quotes, apostrophes and primes fold to
`'` and `"`, and U+2010–U+2015 and U+2212 to `-`; zero-width characters, variation selectors and emoji are
dropped; every kind of Unicode space becomes one ASCII space, runs collapse and the ends are trimmed.
**Case is not folded** — it is visible, and the same dialog in the app confirms deleting a member — and a
title that folds to nothing (emoji only) is confirmed by the exact string instead. The client applies the
identical function (`web/lib/confirmTitle.ts` and `bff/src/lib/confirmTitle.ts` are byte-identical, and a
test holds them so), because loosening only the button would have traded a dead control for a 400. On one
real library 38 of 241 titles carried a curly apostrophe, a dash, an entity or a non-breaking space and so
could not be confirmed from a keyboard at all.

**Verify chapter files.** `POST /api/admin/tasks/verify/run` (since v0.37.0; the Tasks panel's *Verify
chapter files*) is the repair for a database restored without its chapter files. It is **detached**, like
`update` and `cleanup`: one stat per row over a network share is minutes on a large library, and a request
held open that long dies at the reverse proxy while the walk keeps going. It answers **200** `{ok: true,
started: true}` at once, or `{ok: false, error: 'busy'}` while a walk is already going; the counts are not in
the answer — they land on `GET /api/admin/tasks` (the panel polls every 5 s) as the `verify` entry's
`lastResult`, and in the audit row `library.verify {checked, missing, readLibraryMissing, unmounted, ms}`
written when the walk ends, beside the usual `task.run {task: 'verify'}` at the press. Per root it stats
every un-pruned row (both roots are walked and counted), but **only rows under the download folder**
(`/library-dl`) are marked, as pruned with `pruned_reason = 'missing'` (rows never deleted; the cover moves to
the lowest live chapter): a re-fetch lands there on the same row, whereas a read-library (`/library`) row
marked missing would be "fetched again" into a different row, the tombstone would never clear and the
number would be listed twice. A read-library row whose file is gone is counted in `readLibraryMissing` and
never marked — those files are the engine's or the admin's to put back. Per root, the **whole-batch rule**
from the read-chapter cleanup decides what a missing root means: a root where no checked row's *file* is
present — an empty folder is not proof of a mount, the downloader creates folders while a share is down —
or that cannot be read at all, is a volume that is not mounted (or an empty disk, which looks identical
from inside the container), so it marks nothing and is reported in `unmounted` as its bare path; and by
the **90 % rule** a root where more than nine rows in ten have no file is refused the same way, reported as
`"<root> (95 % of 20 chapter files missing)"`, so one stray download on a bare mount cannot turn "unmounted"
into "mark everything else" (exactly 90 % is still marked). `'missing'` is the one `pruned_reason` the
updater does **not** count as held (`pruned_at IS NULL OR pruned_reason IS DISTINCT FROM 'missing'`; NULL
is the cleanup and anything marked before v0.37.0, `'deleted'` is *Delete files*), so the next sweep — and
Fetch newest — download those chapters again onto the same rows and the scan clears the mark; a row below a
series' `chapter_floor` is outside the sweep's want-list and comes back through `chapters/refetch` only. A
row the cleanup already marked keeps its reason. It never runs at boot or on a schedule. `GET /api/admin/tasks`
always lists it: `{id: 'verify', name: 'Verify chapter files', schedule: 'on demand · after a database-only
restore', lastRun: number | null, lastResult: {ok: true, checked, missing, readLibraryMissing, unchecked,
unmounted: string[], roots, ms, stopped?: 'shutdown'} | null, running}` — `checked` is rows whose file was looked for
under roots that were not skipped (both roots), `missing` the download-root rows marked this run, `unchecked` the
rows whose file could not be looked at (a stat that failed with anything but ENOENT/ENOTDIR, such as EACCES or an
I/O error: never marked, never counted as checked, and a root where every row was such is reported in
`unmounted`). `lastRun`
and `lastResult` are persisted in `server_settings.verify_last_run` / `verify_last_result`, so a restart does
not turn the last run into "not run yet"; a run that threw stores a NULL result, so no stale healthy line
comes back. A shutdown stops it between batches; what it had marked stays marked, because it was true.

**Rescan everything.** `POST /api/admin/tasks/rescan/run` (since v0.55.4, discussion #150; the Tasks panel's
*Rescan everything*) starts a **preview** and changes nothing: a library scan first, then one stat per live chapter
row's own file under the library and the download folder (never a hidden or merged series', nor one mid-renumber),
detached like Verify — it answers `{ok: true, started: true}` or `{ok: false, error: 'busy'}`. `GET
/api/admin/tasks/rescan/status` is the run, live, and the plan it ends with (polled every 2 s while one runs): `{running:
'preview' | 'apply' | null, phase: 'scan' | 'look' | 'pair' | 'numbers' | 'mark' | 'renumber' | null, done, of,
startedAt, error, plan, last, lastRun}` (an Apply's phases since v0.55.7: `'mark' | 'merge' | 'follow' | 'renumber'`). Per root it
applies Verify's whole-batch rule and 90 % rule (`plan.unmounted [{root, missing?, of?}]`); only ENOENT is a gone file
(`plan.unchecked` counts the rest, left alone); a gone row in your own folder whose fingerprint matches a live row's is
*moved or renamed* and kept (`plan.moved`, `movedList`) -- and since v0.55.7 one never fingerprinted pairs with the ONE
live row anywhere with the same file name in another folder, exactly the same stored mtime and, when both rows know it,
the same size, first seen by a scan after the one that last saw the gone row (`created_at` > its `updated_at`; since
v0.55.7 a scan stamps a new row's `created_at` with its own start) -- zero or two such rows, or a row another gone row
or a fingerprint twin would claim too, is no pair; the pair is used for `follow` and `merges` alike and never to mark a
row -- and `plan.follow` (v0.55.7) counts the pairs inside one series; the
download folder's gone rows are only counted (`plan.downloads`, Verify's to mark); and `plan.emptied` / `emptiedList`
are the series with every live chapter gone (`emptiedList[].into {seriesId, title}`, v0.55.7: the one series every live
chapter of it moved into, when they all went to one and the viewer may list it). `plan.merges [{seriesId, title, into:
{seriesId, title}, chapters}]` / `mergesTotal` (v0.55.7) are the merge opt-in: those series, when the merge route itself
would merge them there and neither is mid-renumber. `plan.numbers` is the opt-in: each series whose numbers the v0.55.2
file-name rules would change, with `chapters`, `readers`, `overrides`, `tracked`, `up`, `down` and `examples` —
posting-order and mid-renumber series left out. Lists name only series the viewer may list. `POST
/api/admin/tasks/rescan/apply {plan, renumber?: seriesId[], merge?: seriesId[]}` applies it, detached, refused as `{ok: false, error}`
with `busy`, `no_plan`, `stale` (replaced, or older than 30 minutes), `applied`, `not_in_plan`, or the job it would
run beside (`sweep_running`, `autofix_running`, `repair_running`, `verify_running`, `cleanup_running`,
`scan_running`). A series a download is writing into or a check is reading as it reaches it (a Fetch and its lanes,
the slow archive's chapter, Fetch newest, a repair) is left alone — neither marked nor renumbered, counted in `busy` —
and every other series it changes is held busy until it is done, so no Fetch (409 `busy`), archive chapter or Fetch
newest starts in it meanwhile, and the chapter sweep (since v0.55.7) puts it to the back of its queue once, then skips
it (`skipped`, unstamped, so the next sweep takes it first). Under `withScansHeld` each planned row is checked again (same id and file, still live, file still
gone, no live fingerprint twin, the library folder still holding a file the preview saw) and marked pruned with
`pruned_reason = 'deleted'` — held, so the sweep never fetches it back — and the covers and counts of the series it
touched are recomputed. Since v0.55.7 every pair inside one series is asked again too (both rows unchanged, one
fingerprint -- or, for a row never fingerprinted, still the one live row with its name and time -- the old file still
gone and the new one there) and, when the new row holds nothing of anyone's (no
progress, reading event, bookmark, note, offline copy, override, or page marked by hand), the old row takes the new
file — root, file, mtime, size, fingerprint, its number and title read from the new name by its own rule — the new row
is deleted and the cover moves with it: the chapter shows once, its id and history kept (`followed`); a new row that
holds something is kept beside it (`twins`). Each series in `merge` (only ones `plan.merges` offered, else
`not_in_plan`) is asked again — `mergeRefusal` still null, neither mid-renumber, every live row still gone with a live
twin in the other series whose file is there, both held — else left alone (`notMerged`); then the tracker link is
copied to the other series where it has none for that provider (never over one it has; a person's link as it is, an
automatic one keeping `checked_at` only when every name the absorbed series goes by is one the other will go by and
Check online matches is not running, else unchecked for that check to judge), the series is merged as `POST
/api/admin/series/:id/merge` merges (audited `series.merge` with `via: 'rescan'` and the plan id), and its pairs follow
as above (`merged`). Then the ticked series are renumbered in one transaction (name_rule 2, number, number_end; a
number set by hand and a `'missing'` row are kept), with nothing pushed to any tracker. It never erases a row, touches
a file, marks the download folder, relabels a row already pruned, hides a series or changes a tracker floor, read
mark, favourite or rating; the only row it deletes is a duplicate the scan made for a moved file, holding nothing. The
result (`{marked, back, changed, moved, followed, twins, merged, notMerged, busy, downloads, emptied, unmounted,
renumbered: {series, chapters}, ms, stopped?}`) is the `rescan` entry of `GET /api/admin/tasks`, persisted in
`server_settings.rescan_last_run` / `rescan_last_result`; audit `library.rescan`, and `library.rescan_numbers` when
the opt-in renumbered something. Never at boot or on a schedule.

**Check online matches.** (since v0.55.7, #168) The matches stored by title before v0.55.7 checked them, held to the
title check (*Online matches carry the series' name*, under the image routes): every automatic AniList link
(`series_trackers.linked_by` NULL) and every cover and banner of `series_art` served from AniList's or MangaDex's
servers, against what AniList and MangaDex call those entries -- asked by id, 50 per AniList request and 100 per
MangaDex request, paced. A link to another work is removed, with the tracker floors recorded against it; a cover or
banner of another work is cleared to a miss (an adaptation's banner stands when its anime is related to a manga named
as the series); a person's link, an admin's art, a source's own cover and an entry the service no longer answers for
(`unanswered`) are left as they are. A link named as the series only by a synonym moves to the entry a title search
names so by its own title, when there is one (since v0.103.1; one search more, paced): its floors go, the cover and
banner the old entry gave the series become the new entry's (`series_art.rev` goes up, so the pictures made from the
old ones are not served again), and the direction and type are learned again from the new entry. It runs in the
background a couple of minutes after a start, then every 6 h, on whatever is still unchecked (`checked_at` NULL on
either table: rows from before v0.55.7, a link an edition copies, rows an older version writes after a rollback) --
and once on every automatic link, checked or not, after an upgrade that changed the rule
(`server_settings.match_check_rule` below the current one) -- resumable, every verdict written as it is reached; a service that
does not answer stops the run with nothing decided for what it had to judge (`stopped: 'unavailable'`). `POST
/api/admin/tasks/matches/run` checks every automatic match again, detached: `{ok: true, started: true}` or `{ok:
false, error: 'busy'}`. `GET /api/admin/tasks` lists it as `{id: 'matches', name: 'Check online matches', schedule:
'in the background, rechecked every 6h'}` with the last run that checked something: `{matches, removed, moved, links:
{checked, removed}, art: {checked, cleared}, unanswered, stopped?, ms}`, persisted in
`server_settings.match_check_last_run` / `match_check_last_result`; audit `library.match_check` with the counts and
the links and pictures removed (up to 50 named), and the links moved (`moves`, up to 50 named).

**Repair the library.** `POST /api/admin/tasks/repair/run` (since v0.41.0; the Tasks panel's *Repair
library*, and the *Fix* / *Fill now* / *Retry now* keys and the *Reset the solver* action on the Health page —
*It's fine* is the separate `confirm-short` route below) runs the nightly repair now. It is **detached**, like `update` and `verify`, and answers **200**
`{ok: true, started: true}` (since v0.49.0 with the run's id, below); a full run's counts land on `GET
/api/admin/tasks` as the `repair` entry's `lastResult`.
It is the only task that takes a **body**: `{only?: ('solver' | 'count' | 'failures' | 'short' | 'gaps' |
'groups' | 'names' | 'directions' | 'details')[], seriesId?, bookId?, sourceId?, now?}`. With no body it runs all nine
steps over the whole library, in that order. `directions` (since v0.48.0) asks MangaDex (the original language of every
series that follows it) and AniList (the country of origin of every linked series) about the series whose
reading direction nothing has said yet — at most `REPAIR_DIRECTIONS_MAX` (500) series per service a night, 100
ids per MangaDex request and 50 per AniList request — and reports `directions: {asked, learned}`.
`groups` (since v0.47.0) does nothing unless group upgrades are switched on —
`groupUpgrade` on `PATCH /api/admin/settings`, `group_upgrade` on its GET, off by default — and each swap it
makes is audited as `book.group_upgraded`. It never looks at a file with no group: that file could already be the
preferred group's copy. **Replace with preferred copies** (#530) is the one-off, per-series exception, on its own
route rather than this body: `GET /api/admin/series/:id/preferred-copies` is the dry run -- the stored listing and
preferences, no source asked -- answering `{chapters, numbers, waiting, max, paused, ranked}`: how many chapter
files with no group a press would try (their `numbers`), how many qualify but wait out a failed attempt
(`waiting`, a week), how many one press takes (`max`, `REPAIR_PREFERRED_MAX`, 50), whether the series' updates are
paused (nothing is replaced then) and whether its preferences rank any group at all. A file qualifies only when
its own source lists the number with no group either (the copy it was written from, when the row names it; a
source that no longer lists the number does not count), the replacement comes from a **different** source the
series follows, and its group is one the preferences **rank**; every other group-upgrade rule applies as it is
(owned files only, never a picked, hidden or page-missing chapter, a listing refresh first, the page count before
the download and never a shorter copy, `upgrade_tried_at` stamped on every attempt). `POST` starts it as a repair
run scoped to the series -- kind `preferred_copies`, `only: ["groups"]` -- and answers `{ok: true, started: true,
run, chapters}` (followed on the status route below, like any run), or **200** `{ok: false, error}` with `unranked`,
`paused`, `nothing`, `sweep_running` or `busy`; **404** for a series that is gone, **409** `busy` while another task
is changing its folder. It ignores the `groupUpgrade` switch (a press, like Run now ignores `repair_enabled`); each
swap is audited as `book.group_upgraded`, and the run as `library.repair` with `preferredCopies: true`.
`names` (also v0.47.0) borrows chapter names from another source
and likewise does nothing unless `borrowNames` is on for the server or for a series (`borrow_names` on the
settings GET, `borrowNames` on `PATCH /api/admin/series/:id`, where `null` follows the server); it writes
`lib_books.chapter_name` only, marked with the donor in `chapter_name_source`, and switching it off clears
exactly those. `details` (since v0.73.0) fills in a description, genres or an author for the series that have none of
their own, and a cover for one with no chapters yet — from AniList in one batched request by id (series linked there,
in libraries whose AniList lookups are on, in English), then from a series' own source and the ones it follows, for at
most `REPAIR_DETAILS_MAX` (15) series a night that are kept updated; in a library whose provider is ComicVine, the
description comes from the ComicVine volume the series is linked to (see *ComicVine as a library's provider*). Apart
from ComicVine's look, which runs first for the libraries that chose it, it does nothing unless `fillDetails` is on
(`fill_details` on the settings GET, off by default), and reports `details: {asked, filled}` (`{off: true, …}` while
off). What it fills in sits below the series' own details and an admin's edit (`series_auto_details`), and switching
it off deletes it.
Each target belongs to exactly one step — `seriesId` to `gaps` (that series, ignoring the 24-hour re-check
cooldown), `bookId` to `short` (that chapter), `sourceId` to `failures` (that source's failed chapters,
whatever their age) — and a target sent **without** `only: ["<its step>"]` is a **400** `bad_request` with a
message naming the step, rather than a full nightly run carrying an argument four steps ignore. `only` takes
each step at most once. `now: true` is for the whole library only, and only where the `failures` step runs (a
**400** otherwise): that step then resets every source's failed chapters whatever their age and re-checks up to
10 series from the sources that can be asked now. Health's *Fix all issues* sends it, and since v0.49.0 so does
the *Fix all* on its *Chapters that would not download* card.

Two refusals, deliberately different: `{ok: false, error: 'sweep_running'}` while a chapter sweep is
running, and `{ok: false, error: 'busy'}` while another repair is. The two jobs never overlap in either
direction — both download into the same series folders and both write `lib_books` for what landed — so each
tick waits ten minutes for the other, and `runSweep` itself refuses while a repair holds the folders. The
refusal is symmetrical in the answer too: `POST /api/admin/tasks/update/run` answers `{ok: false, error:
'repair_running'}` while a library repair is running, for the same reason and in the same words as the
repair's `sweep_running` — a shared `busy` would tell the admin that the task they just pressed is the one
that is stuck. The `repair_enabled` switch gates the **schedule only**: a run somebody asked for always
starts, because nothing the repair does is destructive; the nightly honours the switch and reports
`skipped: 'disabled'`.

`GET /api/admin/tasks` always lists it: `{id: 'repair', name: 'Repair library', schedule: 'every 24h · never
during a chapter sweep'` (or `'switched off · on demand'`), `lastRun: number | null, lastResult, running}`,
persisted in `server_settings.repair_last_run` / `repair_last_result` so a restart keeps the last run; a run
that threw stores a NULL result rather than leaving an older healthy line. The result is `{ok: true, ms,
only?, counted, uncounted, short: {looked, replaced, confirmed, left}, gaps: {series, followed, fetched,
unfillable, sweep}, failures: {reset, retried?: {series, added, failed}}, solver: {reset, unblocked,
expired}, skipped?: 'disabled', stopped?: 'shutdown' | 'disk'}`. Audit: `task.run {task: 'repair'}` at the
press and `library.repair {only?, seriesId?, bookId?, sourceId?, summary, stopped?, replaced[], confirmed[],
followed[]}` when the run ends (`user_id` NULL for the nightly), plus `book.short_fixed` for each chapter
replaced and the existing `series.follow_source` for each source followed.

**Since v0.49.0 every run is kept, and only a full run is the Tasks line.** The answer is `{ok: true, started:
true, run}`, `run` being the run's id (a uuid). Every run — the nightly and every Health press — is a row in
`repair_runs` (pruned to at least the newest 50 and everything from the last 90 days), but only a **full** run (no
`only`: the nightly, or Tasks → Run now) writes `server_settings.repair_last_run` / `repair_last_result`, so `GET
/api/admin/tasks`' `lastRun`/`lastResult` stay the nightly's when someone presses *Fix* on one chapter, and the
nightly's schedule (armed after a restart from `repair_last_run`) no longer moves either. The `repair` entry adds
`lastOrigin` (`'nightly' | 'manual' | null` — who started the run the line shows, `null` while the run history has
not caught up with it), `startedAt`, `run` (the running run's id), `nextAt` (when the nightly is armed for) and
`latestOther` (the newest scoped run). Every task entry carries `scheduleKey` (the schedule sentence with
`{placeholders}`, a locale key on the web) and `scheduleVars`; `schedule` stays the English sentence. The result
may carry `stepMs` and `skips: [{step, target?, why, until?, detail?}]` — `folder_busy`, `not_eligible` (with
`detail`: `gone`, `confirmed`, `partial`, `not_owned`, `not_short`), `no_gaps`, `source_cooling_down` (with
`until`), `source_off`, `solver_down`, `no_searches_left` — so a press that did nothing says why. Fill now
(`seriesId`) looks at the series even while its automatic updates are off, and fetches the gap chapters a source it
already follows lists (at most 20) instead of leaving them to a sweep.

`GET /api/admin/tasks/repair/status` is the run, live, for the Health page (polled every 2 s while a run is going;
memory and a memoised history digest only): `{running, sweepRunning, enabled, nextAt, run, last, recent, lastFull,
limits, estimates, stepTypicalMs}`. `run` is `null` or `{id, startedAt, origin, mine, kind, only, target, steps,
step, stepIndex, stepStartedAt, stepMs, planned, current {kind, seriesId?, bookId?, title?, number?, sourceId?,
phase, done?, of?}, counts, budget {left, of}, shortReserve, skips, cancelRequested}` — who started it is never
sent, and a series title is dropped for a viewer who may not list that series. `last` is the newest finished run of
any kind: a page that pressed a fix watches for ITS id there. `limits` is every bound the process runs with (env
overrides applied); `estimates` maps a run kind (`full`, `fix_short`, `fill`, `retry`, `steps:<a+b…>[:now]`, plus
up to ten named in `?kinds=`) to `{typicalMs, runs, worstMs, downloads}` — `typicalMs` the median of its last five
finished runs, `worstMs` the sum of the waits the code bounds (null when a planned step has no such bound), and
downloads a count, never folded into the time. `lastFull` is the newest full run that finished, a nightly the
switch turned away (`skipped`) included and one a restart cut off (`interrupted`) not. `GET
/api/admin/tasks/repair/runs?limit=1..50&id=` lists the kept runs, newest first: `{content: [{id, startedAt,
finishedAt, origin, username, mine, kind, only, target, status, ms, stepMs, result, notes}]}`. `notes` (`{replaced,
confirmed, followed, upgraded}`) names series by title alone, with no id to hold each one to the 18+ hide, so it
is `null` unless the request carries `?adult=1`; a title in `target` or a skip is dropped for a viewer who may not
list that series. Both are admin-only.

What one run may cost is bounded by `REPAIR_HOURS`, `REPAIR_COUNT_MAX`, `REPAIR_SHORT_MAX` and
`REPAIR_GAPS_MAX` (plus `REPAIR_PACE_MS`); their defaults and ranges, and the bounds that are fixed rather
than configurable, are in [CONFIGURATION](CONFIGURATION.md#the-nightly-repair).

**Confirm a short chapter.** `POST /api/admin/books/:id/confirm-short {confirmed?: boolean = true}` records
that a one- or two-page chapter really is that short at the source: it sets `lib_books.short_confirmed_at`,
which greys the row on the Health page (listed with `fixed`) and stops the repair investigating it.
`{confirmed: false}` withdraws it and the chapter is an open finding again. **404** for a chapter that is not
there; audit `book.short_confirmed {id, seriesId, title, number, pages, confirmed}`. The nightly writes the
same stamp itself, but only with proof — one copy from each of up to three sources the series follows, every
one of them answering two pages or fewer, with none silent, in a cooldown, left unasked by that cap or
answering with an empty page list (an empty page list is a parse failure, not a zero-page chapter), and a
search that found no other source — and the stamp is cleared automatically whenever the file changes
underneath it, because the proof was about bytes that are no longer there.

**Following a second source.** `POST /api/admin/series/:id/sources {planId, source, sourceSeriesId}` makes
the updater merge that source's chapter list with the primary's on every check; it answers `{ok, sources}`
with the series' full source list, primary first. The candidate must come from a `POST /api/sources/fill/scan`
plan for this series and the plan must have found it followable — at least 90% of the chapter numbers
already held listed there, with a verdict of `ok` or `nothing_to_fill`. There are two ways into a follow —
this route, and `alsoFollow` on `POST /api/sources/add`, both admin-only — and both make the "same series?"
judgement on the server, starting from that rule (`followable()` in `lib/fill.ts`): here from a plan, with
the admin looking at each candidate; there from the add's own listing plus the candidate's title, and the
numbering both ways unless the title is exact on a listing of at least ten (`lib/autoFollow.ts`, described
under the add route). Neither takes a bare pair on trust, which would let a client follow anything it
could name. Refusals: **409** `plan_stale` (scan again), `is_primary` (since v0.54.0 also for a plan's candidate
that has become the main source since the plan was made), `source_unavailable` (adapter not
loaded or disabled), and since v0.52.0 (#123) `language_differs` -- the source is in another language than the
series; the scan never offers one, so only a plan from before the series' language changed meets it. Its `message`
and `messageSaid` (`follow.languageDiffers`, `{theirs, ours}` as language codes) name both, and `edition: {of, lang}`
is the add route's edition to add instead -- or, when the work already holds an edition that may follow the source,
`edition` also carries `existing: {id, lang}` (that edition's series id and language) and the sentence is
`follow.languageDiffersEdition` (`{theirs, ours, edition}`): follow it on that edition instead; **400** `not_in_plan`, `not_followable` (with `reason` and `coverage`), or
`bad_request` when the plan belongs to another series; **404** for an unknown series. Following the same source again updates its
series id and coverage, and makes a follower the add-time path chose the confirming admin's (`auto:
false`). `DELETE /api/admin/series/:id/sources/:sourceId` stops following it (**404** when
the series was not) and answers the remaining list; chapters already downloaded from it stay, but the
listing rows it carried go at once, so its ghosts leave the series page and nothing can be fetched through
it before the next check.

With a follower in place, the updater takes each missing number from whichever followed source offers the
best copy — a ranked group first, then a hosted copy over an external link, then the primary over the
followers in the order they were added, then the earliest release — and a series whose primary is in a
cooldown still updates from a follower that answers; it is `blocked` only when every followed source is.
Since v0.54.0 a source an admin switched off (`POST /api/admin/sources/:id/disable`) is asked for nothing by the
sweep, *Check now* or a listing refresh -- not its chapter list, and not a chapter, even one chosen before it was
switched off (another followed source's copy of the number is taken instead): before, only *Fetch newest* left it
alone. A series whose every source is switched off is not asked at all: the sweep counts it as `off` (not a
failure), stamps nothing and leaves its listing standing. The sweep's queues follow the source each series is
asked through -- the first it follows that is loaded and not switched off -- so a dead main source's cooldown no
longer parks series that update from their followers.

**Attaching a source by hand.** `POST /api/admin/series/:id/attach-source {source, sourceSeriesId, as, old?, force?}`
attaches a source a person picked (`as`: `follower` or `main`) without the chapter-overlap gates, so a series with one
chapter or none (which the fill scan and Find other sources cannot judge: they need 3 chapters to line up) can take a
source. The person has searched and compared the numbers, and that is the judgement of them. The pair itself is still
checked: the server asks the source for the title (under its usual time budget), and its own title must be the series'
title or one of its other names, else **409** `title_differs` with `theirTitle` until the request says `force: true`;
what the source calls it is what is stored, and a title the source rates adults-only is refused to an age-limited
account and makes the series 18+. What is not a matter of opinion stays: the source must be loaded, switched on, out of
any cooldown (`cooling`) and within the admin's age reach, and must say what the title is (`unreachable`); the language
guard (`language_differs` + `edition`), posting-order numbering, a pending renumber and a run inside the series refuse,
and a follower is still capped (`cap`). `as: main` hands the checked pair to the main-source switch, which writes it in
its own transaction (`old` as for `main-source`, default `drop`), so a refused move changes nothing; a series with no
main source takes the pick as its main whichever is asked. It answers `{ok, as, from?, old?, theirTitle, sources}` and
starts a listing refresh, or **409** `{error, message, messageSaid}` (`is_main`, `posting_order`, `renumber_pending`,
`busy`, `source_unavailable`, `cooling`, `unreachable`, `cap`, `moved`, `title_differs`, `language_differs`), **404** for
a series the admin cannot see; audited as `series.attach_source`. `DELETE /api/admin/series/:id/sources/:sourceId` on the
**main** source detaches it: a follower takes over (the old main is dropped; `{ok, promoted, sources}`), or, with none,
the series is left with no source (audited as `series.detach_main`); a series numbered by posting order refuses, since
nothing could attach a new main to it afterwards. Files, progress and the folder never move either way.

**Making a follower the main source** (since v0.54.0). `POST /api/admin/series/:id/main-source {sourceId, old?}`
makes a source the series already follows its main source -- only a followed one: its follow is the "same series?"
judgement already made, and the sweep already merges its chapters, so the switch changes which source wins a tie
and the label, not which chapters arrive. The pair moves under the series row's lock and the promoted row leaves the
followers. `old` says what becomes of the old main: `auto` (the default) keeps it as the last follower while it still
carries the series (`standing` usable or cooling) and the follower cap has room; `keep` and `drop` decide. A dropped
old main takes its listing rows with it, as an unfollow does, and the chapters it failed are filed under the new main
with their tries back (since v0.55.3, *Failed chapters follow the series*; before, they got their tries back under
the old one). A series whose language was only inferred from its main source is pinned to that language when
the new main would say otherwise (`langPinned`), so the language guard, its editions and Komga's `language` do not
change by the way. Its last-check figures, folder, cover, reading direction and floor stay. It answers `{ok, from, to,
old: kept|dropped, langPinned?, sources}` (read before the listing refresh it starts through the new main), **404**
`not_found`, or **409** with `message` and `messageSaid`: `is_main`, `not_followed`, `posting_order` (the series
takes its chapters from its numbering source alone), `renumber_pending`, `busy` (a check, the sweep or a listing
refresh is inside the series), `source_unavailable` (not loaded, switched off, or beyond the admin's age reach),
`moved` (the main changed meanwhile) or `language_differs` (with `edition`, as the follow route answers it). Audited
as `series.main_source` with `via: manual`. Each entry of `sources` (here, in the follow and unfollow answers and in
`GET /api/series/:id`) carries `standing`: `usable`, `cooling` (a cooldown, or since v0.55.1 a rate limit at the
chapter list, the pages or the images), `failing` (a confirmed failure at the chapter list, the pages or the images,
or the site's own offline notice), `off` (switched off) or `not_loaded`.
`GET /api/admin/series/:id/check` now reports `waiting` alongside `added`: the number of missing chapters
held back for a ranked group (omitted when none). The `frozen-series` health check lists a series whose
primary is gone but which still follows a live source as information rather than a warning.

**Other names** (since v0.49.1; the idea and the parsing are @TIGamingTV's, PR #119). A series keeps the other
names it goes by: `GET /api/admin/series/:id/alt-titles` answers `{titles: [{title, norm, origin, addedBy,
createdAt}]}`, an admin's names first. `origin` is `admin` (typed here), `import` (a tracker's synonyms, kept
when an import added the series) or `description` (read from the series' main source's own description --
"Alternative Titles:"-style lines at the start of a line, Latin script only, each key at least five characters,
at most twenty -- when the series is added and whenever that source's details are read again). `addedBy` is a
username (null for a name the server read). `POST {title}` adds one and answers the list: **400** `non_latin` or
`too_short` (a key under five letters or digits), **409** `exists` (the same key, or the series' own title).
`DELETE .../alt-titles/:norm` removes one by its key and answers the list; it is idempotent. A removed name stays
removed, whatever its origin -- out of every list and search, and not brought back by a later read of the source's
description or by an import -- until an admin types it again with `POST`, which makes it theirs. A merge carries
the names to the survivor, and
Forget erases them. Every search for another source asks under the title and up to three of these -- Find other
sources below, the add's `alsoFollow` judgement, the nightly source hunt, borrowed chapter names and Find
missing chapters (`POST /api/sources/fill/scan`, before the typed `altTitle`) -- and an other name matches
**exactly**, never by containment, and is then measured by the numbering both ways: a sequel's page may list its
parent's name.

**Find other sources** (since v0.49.1). `POST /api/admin/sources/find {seriesIds}` (up to 500, in the order
given) or `{sourceId}` (every series whose **main** source that is -- the "this site is down" case) starts one
background run and answers **202** `{runId, total}`; **409** `{error: 'busy', runId}` while another is going,
**400** `empty_scope` when nothing named is a series this admin may see (or `bad_request`). Per series it skips a
series numbered by posting order (`why: posting_order`) or already following two sources (`full`); otherwise it
searches the sources the starting admin may reach (their own age cap, as Discover and the manual follow route read
it: an admin reaches every source, including extensions flagged adult) in scan order -- never its main source,
never one it follows, never one disabled or cooling down -- under its title and up to three other names (a series
with none stored is first given the ones its stored description, or else its main source's, lists), stops once the free follower slots are filled or three sources carried the title, judges each candidate as
the add's auto-follow does, and follows the ones that qualify with the admin as their author. It waits while a
sweep, a repair or the daily source check runs, paces 1.5 s between series that searched, gives a series 90 s, and
its searches report nothing to source health (a site that fails one is neither put in a cooldown nor marked
failing). `GET /api/admin/sources/find` answers `{running, run, recent}`: `run` is the running run or else the
newest, `{id, status: running|done|stopped|failed|interrupted, total, done, followed, startedBy (a username),
startedAt, finishedAt?, sourceId?, sourceName?, current?: {seriesId, title}, waiting?: sweep|repair|check,
results: [{seriesId, title?, followed: [{sourceId, name, chapters}], why?}]}`, and `recent` the newest 20 runs
without `results` or `current`. Since v0.52.0 `?runId=` reads that kept run in full as `run` instead, an earlier
search reopened (a review-first run's matches can still be decided there), or **404** `not_found` when no kept run
has that id. `done` counts the series searched through: a series a stop cut short with nothing to show is listed
as `not_tried` and, since v0.52.0, not counted (runs kept from before count it). `why` is set when nothing was followed, and says exactly what happened. Decided
without a search: `posting_order`, `full` (two sources followed already), `too_few` (fewer than three chapter
numbers, which nothing can be measured against) and `no_source` (no other source to ask: all turned off, cooling
down or excluded). After one: `refused` (a candidate failed the title and chapter-number check), `no_answer`
(nothing answered, or the source that carried it did not answer for its chapters), `followed_already` (nothing
new, for a series that already follows another source -- which lists it) and `no_match` (nothing, and the series
follows no other source). `not_tried` is what a stop, the series' 90 s wall or a restart cut short -- never "not
found". A run that ends stopped or `interrupted` lists every series it never reached as `not_tried`: a shutdown
gives the run a few seconds to close its own row, and a row still running after a restart is closed at boot the
same way, from the series ids its scope resolved to when it started. A series the viewer may not list keeps its
entry without `title`.
`POST /api/admin/sources/find/stop` stops the run at once (`{stopped}`; false when none was going). When a run
ends, every series that gained a source gets a listing refresh, 1.5 s apart (nothing is downloaded: the sweep
takes the new chapters from there), the Health summary is refreshed, and `source.find` is audited with the scope
and the counts (each follow as `series.follow_source` with `via: find_sources`). While it runs, `GET
/api/sources/jobs` carries its card to admins: `kind: find_sources`, `done`/`total` in series, `followed`,
`current` (hidden like any run's), `downloads: false`, and `waiting` (`sweep`, `repair` or `check`, as the run's
own `waiting`) while it waits for one of those. On Health, a failing (or turned-off) source that is some
series' main source carries the action `find_sources` with `findSeries`, and so does a "Series that can no longer
update" row whose reason is its source. Since v0.54.0 such a source row carries `replace_source` before it, when the
source is switched off or failing at a step an update needs (the chapter list, the pages or the images, or the
site's own offline notice; not a cooldown, not a failure at search alone): the replace mode below. The
`frozen-series` check also lists a series whose main source is loaded but switched off or failing
(`frozen.failing` {n, source, offline}) and that follows nothing that can update it -- a follower counts only while
it is usable or cooling down -- with `replace_source` and `find_sources`; a series that still has such a follower is
`info` (`frozen.followingDown` {source, state, names}) with `replace_source`. A main that is only cooling down is not
listed. Since v0.55.0 a row whose source is dropped by `SUWAYOMI_MAX_SOURCES` (`frozen.overLimit`) carries `free_slot`
in their place, with `sourceId`: the client opens Admin → Sources on it to free a slot (no server action), since the
source itself works. Since v0.55.1 that is a source the last registration left out for want of room, the record the
sources overview's `overLimit` reads; one switched on that the engine no longer offers reads `frozen.uninstalled`. Since v0.55.1 the `source` of every `frozen.*` sentence names the source as the rest of Health
does -- the loaded source's name, else the name the extension engine gave it, else its id -- where it was the id
(`sw:2522…` for a source over the limit); `sourceId` stays the key every action uses.

**Review first** (since v0.51.0, #132; @TIGamingTV's idea from PR #133). `POST /api/admin/sources/find` with
`review: true` runs the same search and the same judgement, follows nothing, and keeps what it found: the run
reads `review: true`, and a series with candidates carries `proposals` (and no `why`) -- the best candidate per
source, in scan order, `{sourceId, sourceName, sourceSeriesId, url?, title, coverUrl?, chapters, ours: {lined, of},
theirs: {lined, of}, coverage, verdict, amber?, state?}`. `coverUrl` is the source's own (show it through `GET
/img/sources/cover`); `ours` is how many of the series' chapter numbers it lists, `theirs` how many of its numbers
the series lists. `verdict: green` is what an automatic run would follow; `amber` is for a person to look at --
`amber: numbering` (a name matches exactly, the numbers do not line up) or `other_name` (it lines up, but matched
only under another name of the series). A title that merely contains the series' with numbers that do not line up
(a sequel's shape) is never proposed. `POST /api/admin/sources/find/:runId/follow {seriesId, sourceId}` follows one:
checked again (the series visible and not numbered by posting order; the source loaded, switched on, not its main
source, reachable for the series' rating, and not followed already -- never re-pointed), then written under the
follower cap with the admin as its author, its listing refreshed, and audited as `series.follow_source` with `via:
find_review`; it answers `{result}`, the series' result as it now reads, or **404** `not_found`, **409** `decided`
(with `state`), `posting_order`, `source_unavailable`, `language_differs` (since v0.52.0: the source is in another
language than the series, with `edition: {of, lang}`, the add route's edition to add instead, and `existing: {id,
lang}` in it when the work already holds an edition that may follow the source, as the manual follow answers it),
`already_followed` or `full`. `POST
/api/admin/sources/find/:runId/dismiss {seriesId, sourceId}` dismisses one for good. `state` is `followed` or
`dismissed`. A series the viewer may not list keeps its proposals without `title`, `coverUrl` and `url`.

**Replace** (since v0.54.0). `POST /api/admin/sources/find {sourceId, mode: 'replace', review?, turnOff?}` runs the
same one-at-a-time job over every series whose main source is `sourceId`, and MOVES them off it: the series that
follow other sources first. Per series, its best working follower becomes its main source at once -- no search, no
pacing -- exactly as `POST /api/admin/series/:id/main-source` switches, the replaced source dropped from it. A follower
may take over when it is usable or cooling down, in the series' language and within the starting admin's age reach;
the best is the one that answered with its list within the week, then the one listing the most of the series'
numbers (in tenths), then the admin's source order, then the one furthest ahead, then the follow order -- a cooling
one only after every usable one. A series with none is searched for as Find does, its dead followers (failing, not
loaded, switched off) not counting against the cap and dropped -- worst first, with their listing rows -- only as far
as a follow needs the room; the first source it follows becomes its main source. Since v0.55.1 that search asks only
a source that can update the series (`standing` usable or cooling), so a source failing at the chapter list, the
pages or the images is neither followed nor made the main source, and the first source it followed that can still
update it is promoted -- none can, and the series stays with `why: no_answer`; a Replace run Fix everything starts
never promotes onto, nor searches, a source that run is replacing too (such a follower is `skipped` as `failing`). A
series numbered by posting order (`posting_order`), waiting for a renumber (`renumber_pending`), no longer on the
source (`moved`), or with a sweep, a check or a listing refresh inside it for 30 s (`busy`) is left alone. Each result adds `promoted: {from, fromName,
to, toName, via: follower|search, old: dropped|kept}` (and then no `why`), `skipped: [{sourceId, name, why: off|
failing|cooling|not_loaded|language|age}]` (the followers passed over) and `dropped: [{sourceId, name}]`. The run reads
`mode: 'replace'` and `promoted` (counted from its results; in `recent` too), and in full `left` (the series on the
source now) and `turnedOff` (whether it is switched off now); its card in `GET /api/sources/jobs` carries `mode`,
`promoted`, `left` and, once ended, `turnedOff`, and -- as the card of any run over one source's series does --
`sourceId` and `sourceName`, the run's summary's: Admin → Sources and Health find a Replace run going for a source by
them. `turnOff: true` (Replace only, never with `review`: **400**) switches
the source off when the run ends done with no series left on it, and drops it from every series' followers with
their listing rows (audited `source.retire`); a stopped run, or one that left a series behind, turns nothing off.
Every switch is audited as `series.main_source` with `via: replace` and the run's id; `source.find` adds `mode`,
`promoted`, `left` and `turnedOff`. With `review: true` nothing is written: a series with followers that could take
over carries them as proposals with `kind: follower` (best first, `amber: cooling|coverage|stale` where one should be
looked at, `newer`, `standing`), a series with none what its search found with `kind: search`, and the one the run
would promote is marked `promote: true`. `POST /api/admin/sources/find/:runId/promote {seriesId, sourceId}` applies
one: a follower's is switched to; a search's is checked as a follow, followed under the cap and switched to. It answers
`{result}` (the proposal `promoted`, the result's `promoted`), **404** `not_found`, or **409** `decided` (with `state`),
`posting_order`, `source_unavailable`, `language_differs` (with `edition`), `full`, `moved`, `busy`,
`renumber_pending`, `not_followed` or `is_main`, with `messageSaid` where it has one. Find and Replace share the one
run at a time (**409** `busy`). `GET /api/admin/sources/:id/replace-preview` answers what a Replace run over the
source would do, counted as the run decides it: `{main, withBackup, toSearch, postingOrder, busy}` -- the series
whose main source it is, those a working follower takes over at once, those it would search for, those numbered by
posting order (left alone), and whether a run is going.

### Admin — extensions (Mihon / Tachiyomi)

Present only when an extension engine is configured; see [extensions.md](extensions.md).

Installed extensions are kept current by a scheduled task, `extensions`, which appears in
`GET /api/admin/tasks` and can be started with `POST /api/admin/tasks/extensions/run` (answers
`{ ok: false, error: 'busy' }` while one is running, `not_configured` when there is no engine). Its interval
and kill switch are `extensionHours` and `extensionAutoUpdate` on `PATCH /api/admin/settings`, whose
response also carries `extensions_configured` -- not a column, and the only field that says whether there is
an engine at all (`extension_hours` has a default, so it is set on every install either way).

Its stored result -- `extension_last_result`, returned as the task's `lastResult` -- carries `refreshed`
(false when the repositories could not be read, with `refreshError`), `updated`, `failed`, `obsolete`,
`updatesAvailable`, `newUpstream`, `removedUpstream`, `reposRestored`, `reinstalled`, `removedOutside` and
`deferred`. A check that could not refresh reports nothing else: it deliberately does not fall back to the
stale catalogue.

`POST /api/admin/extensions/update-all` re-reads the repositories first and then applies everything, which is
the same work the scheduled check does with `forceUpdate`. It answers **409** while a check is running.

`POST /api/admin/extensions/repos` takes `{ url }` -- what a person pasted, at most 2,000 characters. Since
v0.45.0 the server decides what that means: it trims it, unwraps an *Add to Mihon* link
(`mihon://add-repo?url=…`, `tachiyomi://add-repo?url=…`, or a web `…/add-repo?url=…`), adds `https://` when there
is no scheme, and turns a GitHub `…/blob/<branch>/…` file link into the raw file (a branch is never guessed).
A repository is kept only when it brought extensions, counted from the engine's per-extension `repo` field:
**200** `{ ok, url, corrected, added, total, error? }`, where `added` is what THIS repository contributed and
`total` the whole catalogue; `corrected` is true when the alternative address (`index.json` → the
`index.min.json` beside it, or a folder → `<folder>/index.min.json`; the pinned engine reads a list-shaped index
only at an address ending in `/index.min.json`) is the one that worked. Refusals carry a stable `error`:
**400** `bad_url` or `github_page` (a repository page, not its index), **409** `exists` (the same repository
compared without case, scheme, trailing slash or index file name; nothing is written), **422** `empty` (it
yielded nothing and was removed again, with `reason` when the engine's refresh reported one -- v2.3.2243 logs
a missing or unreadable repository without reporting it, so `reason` is usually absent -- and `removed: false`
if the removal failed),
**502** `unreachable` (the engine's list could not be read; nothing was written) or `engine_refused` (the
engine refused the write, with `reason`; the previous list is put back). `DELETE` with `{ url }` removes every
spelling of that repository and answers `{ ok, removed }`; both keep the scheduled check's own copy of the list
in step, so a removed repository is not restored by the next check.

`POST /api/admin/extensions/sources/bulk` takes `{ ids?, langs?, enabled }` (at least one selector) and
switches every matching source in one statement and one registry reload, answering `changed` (rows that
actually flipped), `hiddenLangs`, `registered` and `skipped`. `langs` also records the standing preference:
a hidden language stays off when the next extension is installed, until it is shown again. `ids` do not --
turning one source back on by hand is an exception to the preference, not a change of it. A row whose
language is null is reachable only by id. `GET /api/admin/extensions/sources` carries the per-language
overview as `langs` (sources, enabled, series that came from them, hidden), unaffected by its `q`/`lang`
filters, and `GET /api/admin/extensions/status` reports `registered`, `skipped` and `cap` so the
`SUWAYOMI_MAX_SOURCES` overflow is visible rather than a line in the boot log.

**v0.53.0 redesigned Admin → Extensions.** `GET /api/admin/extensions/catalog` answers a page at a time: `offset`
(from 0) and `limit` (default and maximum 400, so a call with neither still gets the first 400), echoed in the answer
beside `shown` (the page's length) and `matched` (every match), so the last extension of a 1,300-extension repository
is as reachable as the first -- it used to stop at 400 and say "narrow the search". `updates=true` keeps only the
extensions with a newer version waiting, and `hiddenAdult` now counts the 18+ extensions the other filters match (it
counted the whole catalogue); `adultTotal` is the whole catalogue's 18+ extensions that are not installed, whatever was
asked, so `total - adultTotal` is how many the list holds without `nsfw=true`. `POST /api/admin/extensions/catalog/:pkgName` takes `enable` beside `install`, `update`
and `uninstall`: it switches an installed extension's sources on as its install would -- a hidden language's stay off,
and none is ever switched off -- and asks the engine for nothing but the list, answering `{ ok, sources, on, hidden,
registered }`, or **409** `no_sources` when the extension is not installed or provides no source; it is audited as
`extension.enable`. It is what *Turn on its sources* does for an extension installed in the engine's own page, which
shows as installed with every source off. Rows of `GET /api/admin/extensions/sources` carry `used`, the series that came
from that source, on or off; and `POST /api/admin/extensions/sources/bulk` records an id the engine lists that Uchiyomi
has not seen yet before switching it, so a language switch on such a source is not a quiet no-op.

`GET /api/admin/extensions/status` is also what Admin → Extensions' setup screen reads (v0.49.0, #72). With no
engine to talk to it answers `{ configured: false, reachable: false, off, platform, linkedSeries }`: `off` is
`switch` (`EXTENSION_ENGINE=0` while `SUWAYOMI_URL` names the bundled container) or `unset` (no address),
`platform` is the install the steps open on (`desktop`, `compose`, `unraid`, `casaos`, `umbrel` or `unknown`,
from `UCHIYOMI_PLATFORM`, Unraid's `HOST_OS` and the compose files' `EXTENSION_ENGINE`), and `linkedSeries`
counts the series added through an extension. With one it adds `engine` (host and port), `platform`, `retry`
(`{ attempts, since, nextAt }` while the registration retry runs: every 5 minutes after the first few, until
the engine answers; otherwise `null`), `lastTry` and `lastTryOk` (the last attempt to reach the engine, whoever
made it -- this call's own look included -- and whether it answered; v0.49.1), `linkedSeries` and, when the engine
answers, `solver` (`{ supported, enabled, wiring, connectable, url }`, `wiring` one of `ok`, `off`, `localhost`,
`other`, `unsupported`; `url` is never sent on desktop, where it carries the in-app helper's token). When the engine
answers but the last registration missed it, the call registers its sources before replying, which is what
makes the setup screen's **Check again** a plain refetch. `POST /api/admin/extensions/solver` points the
engine's own Cloudflare helper at the solver Uchiyomi uses (`FLARESOLVERR_URL`) and switches it on -- only when
asked, never by itself -- answering `{ ok, enabled, wiring }`, or **400** `not_configured` / `no_solver` (Uchiyomi
has no `FLARESOLVERR_URL` to share) / `unsupported`, or **502** `unreachable`; it is audited as
`extension.solver` with the solver's host only.

**The engine's version, and an engine that does not match (the engine upgrade).** The status also carries `buildType`
(`Stable` or `Preview`), `tested` and `oldest` -- the engine version this Uchiyomi was tested with and the oldest it
works with -- `standing`, how the running engine's version stands against them (`same`, `older`, `tooOld`, `newer` or
`unknown`), and `refused`: the operations the engine refused, `[{ op, message, at }]`, by their name in Uchiyomi's
registry of GraphQL documents and in the engine's own words. An engine that refuses Uchiyomi's queries (an older or
newer one) has answered, so it is `reachable`; Health's *Extension engine* row says *Not compatible* and quotes it,
with the step that changes the engine's version on each platform, and a source failing that way is diagnosed
`engine_incompatible`. A refusal is forgotten once that operation succeeds again, or the engine reports another
version. Since the same release, a repository is the engine's own *extension store*: `GET /api/admin/extensions/repos`
lists the stores by the engine's spelling of each address (the `repo.json` beside a pasted `index.min.json`), and the
add and remove answer as before.

```
GET    /api/admin/extensions/status      GET    /api/admin/extensions/catalog
POST   /api/admin/extensions/catalog/:pkgName
POST   /api/admin/extensions/solver
POST   /api/admin/extensions/update-all
GET    /api/admin/extensions/repos       POST   /api/admin/extensions/repos
DELETE /api/admin/extensions/repos       POST   /api/admin/extensions/refresh
GET    /api/admin/extensions/sources     POST   /api/admin/extensions/sources/:id
POST   /api/admin/extensions/sources/bulk
GET    /api/admin/extensions/sources/:id/preferences
POST   /api/admin/extensions/sources/:id/preferences
POST   /api/admin/extensions/sources/:id/site
GET    /api/admin/extensions/site/:session/stream
POST   /api/admin/extensions/site/:session/input
POST   /api/admin/extensions/site/:session/open
DELETE /api/admin/extensions/site/:session
```

**Open site (v0.91.0, #314).** Mihon's "Open in WebView", for a source whose site wants a sign-in or a check the engine's
background browser cannot pass. `POST /api/admin/extensions/sources/:id/site` with `{ width, height }` opens the source's
home page (its `homeUrl`) in the extension engine's own browser (Suwayomi's WebView) and answers `{ session, name, site }`.
`GET …/site/:session/stream` is the page live, one JSON object a line (`application/x-ndjson`): `frame` (a base64 JPEG
since v0.91.1, a PNG before; at most five a second, the newest), `address`, `load`, `ping` every 15 s, and `closed` last.
Read it with `fetch` and the bearer token. `POST …/site/:session/input` takes `{ input: [...] }`, 1 to 100 of `event`
(mouse buttons, moves, wheel and keys, in the page's pixels), `paste`, `resize`, `home` or `seen` (since v0.91.1: `{ type:
'seen', seq }` says frame `seq` arrived; the next frame goes out only then, or three seconds on, so a slow connection gets
the newest picture rather than a growing queue). `POST …/site/:session/open` with `{ url }` (since v0.94.0) opens a link
in the page: the sign-in link a site emails, which signs in whichever browser opens it. Only the source's own site and its
subdomains (422 `other_site` otherwise), since the engine's browser sits inside the server's network; the link is not
logged. `DELETE …/site/:session` is Done: the page is left, which is
when the engine saves its cookies for its extensions, and the answer is `{ saved, test }`, the source's smoke test after.
Admins only, one page at a time (409 `site_busy` while another admin's is in use), closed after ten minutes without
input. A source an admin has done this for, and any source whose extension answers "Open in WebView…", gets a quiet
visit of its home page when it fails, at most once in half an hour, and the call is tried once more.

**An extension's own settings (v0.49.0, #116).** `GET /api/admin/extensions/sources/:id/preferences` reads the
preference screen Mihon shows for one extension source, through the engine: `{ source { id, name, lang, pkgName,
extensionName }, siblings, preferences, usedBy, renumbers }`. Each preference is `{ key, type (switch, checkbox,
list, multiselect, text), title, summary, visible, enabled, value, default, entries?, entryValues?, dialogTitle?,
dialogMessage?, numbering }`, in screen order; `numbering` marks a setting that changes the chapter numbers the
source gives (the Webtoons extension's *Use sequential chapter numbering*). `siblings` are the extension's other
sources, one per language, and `GET /api/admin/extensions/sources?pkg=<pkgName>` lists the same from an
extension's package name (every row there carries `pkgName` now). `POST` with `{ key, value }` changes one
setting, **addressed by key**: the engine addresses a write by its position on the screen, which an extension
update can move, so the server reads the screen again, finds the key's current position and checks the value
against the setting's type and choices before sending it. It answers `{ ok, changed, applied, remap, preferences,
usedBy, renumbers }`; **400** `unknown_pref`, `ambiguous_pref`, `disabled` or `bad_value`, **404**
`unknown_source`, **502** `unreachable` (the engine did not answer) or `extension_error` (it answered with the
extension's own exception, whose first line is in `message`). Since v0.49.1 every refusal also carries
`messageSaid` (a `pref.*` code, with the setting's title and the refused value, or the exception's line, as
parameters). A changed numbering setting marks every series from
the source that uses its numbers (not those numbered by posting order) with `numbering_pending = 'remap'` -- `remap`
is how many -- and each then waits for an admin to confirm its renaming below. A text setting is audited by its
length only:
extensions keep logins and keys in them.

**A source pack's settings.** A separately built source pack can declare `preferences` on its adapter; those
appear under **Admin → Sources → (source) → Settings** and are stored by Uchiyomi, because a pack has no engine
screen. `GET /api/admin/sources/:id/preferences` answers `{ source { id, name, lang, pkgName: null, extensionName:
null }, siblings: [], preferences, usedBy, renumbers }`; every pack answers with a server-owned
`autoUpdate` switch first (the nightly sweep asks the source only while it is on; `POST`/`DELETE` with that key
change it, audited as `source.auto_update` / `source.auto_update_reset`), then its declared preferences. Each
preference is the extension shape plus `secret`, `set` and `unreadable`. A `secret` value is never returned (`value: null`, `set: true`); `unreadable` says the
stored value could not be decrypted, and the admin is asked to enter it again. `POST` with `{ key, value }` is
validated against the descriptor, not a generic union: booleans, strings up to 4096 characters, and up to 200
choices of 512 characters, **400** `unknown_pref` or `bad_value` with `messageSaid` (`setting.*`).
`DELETE /api/admin/sources/:id/preferences/:key` clears one value, after which the pack falls back to its
environment, `.uchi.env` or in-file constant. A changed value clears the source's detail cache; a descriptor
marked `numbering` queues a remap exactly as an extension's does, and `remap` says how many series. Writes are
audited as `source.pack_pref` and resets as `source.pack_pref_reset`, with text and secret values by length only.
An `sw:` id is refused: extensions keep the route above.

**Chapter numbering (v0.49.0, #116).** A source that gives many different posts one chapter number (Webtoons:
Istrevelia's 226 posts on 13 numbers) is numbered by posting order, 1..K. `GET /api/sources/detail` answers
`numbering` { verdict (strong, hint, none), applied, ordered, posts, numbers, biggest, examples, alt { count,
first, last }, extSourceId? } with `count`/`first`/`last` following `applied`; `POST /api/sources/add` takes
`numbering: 'auto' | 'source' | 'posting_order'` (default `auto`); `GET /api/series/:id/listing` answers
`numbering` { mode, by, pending, note, changedAt, sourceName, extSourceId? } to every viewer of the series; each
copy in `GET /api/series/:id/versions` carries its own `title`. A series already in a library is never renamed
unattended: `GET /api/admin/series/:id/numbering?mode=posting_order|source|remap` answers the plan -- every
file's move with how its post was matched, the books no post matched (`parked`), shared numbers
(`collisions`), `clean` with its `reasons`, and `tracker` -- changing nothing (**502** `unreachable` when the source
does not answer), and `POST /api/admin/series/:id/numbering` with
`{ mode: 'auto' | 'source' | 'posting_order' | 'remap', confirm? }`
answers `needs_confirm` with that plan until `confirm: true`, then `applied` (files renamed in place; book ids,
progress, bookmarks and notes kept), `pending` (not applied yet; the series stays held: the source did not answer,
or the apply was refused, with `error` saying why -- a file already at a target name, or another check inside the
series -- and `plan.reasons` carrying `busy` when a download started meanwhile) or `unchanged` (the numbering it
already has: *Keep the source's numbers* renames nothing). With `confirm`, **409** `busy` while chapters are being
fetched into the folder or a check is inside the series -- the sweep, Check now, a listing refresh, Fill -- which
would fetch into the old numbers after the renames; `message` says which, and since v0.49.1 `messageSaid` too
(`renumber.downloading` or `renumber.checking`), as a refused apply's `error` comes with `errorSaid`
(`renumber.onDisk` or `renumber.leavesRoot` with the `file`). A manual choice is never undone by the
detector. A confirmed apply that runs past a minute answers `pending` with `running: true` and carries on; the
series' `numbering` says when it is done.

Automatic numbering needs a STRONG verdict — at least 12 posts, at least half of them beyond the first on their
number within one group, one number carrying five or more posts under at least three different names — from a
source that reports its posting order (`ordered`: extension sources do); without the order it is a `hint` with
`reason: 'no_order'`. An add numbers at once only when nothing is on disk under the folder, or when the series
kept an assignment for this source (it was removed and is added back): otherwise a folder that still holds
chapters is added in the source's numbers with a renumbering pending, for an admin to review — `pending:
'posting_order'`, or `'remap'` when the series was already numbered by posting order from another source. While a
series waits (`pending` set), it downloads nothing: its listing is kept as it was, the sweep and a bulk *Fetch
newest* skip it, and `POST /api/sources/fetch` and `POST /api/sources/fill` answer **409** `renumber_pending`.
While it is numbered by posting order it takes chapters from its numbering source alone: `POST /api/sources/fill`
from another source answers **409** `posting_order`, as does `POST /api/admin/series/:id/sources` (a follow); the
fill scan lists the series' other followed sources with `why: 'posting_order'` and asks none of them; and the
auto-follow results on a job card, the sweep's source hunt and chapter-name borrowing refuse with the same
`posting_order`. The listing, the files, read marks, floors and trackers all use the posting numbers.

### Images and OPDS
Cookie and HTTP Basic respectively, as described above.

The OPDS catalogue is 1.2 (Atom). Two extensions ride on it, both ignorable by a reader that does not know
them:

- **Page streaming (OPDS-PSE 1.1).** Every chapter entry carries a
  `rel="http://vaemendis.net/opds-pse/stream"` link whose `href` is a template,
  `/opds/book/:id/page/{pageNumber}?maxWidth={maxWidth}`, with `pse:count` (pages), and, when this reader
  has progress in the chapter, `pse:lastRead` and `pse:lastReadDate`. `{pageNumber}` is **zero-based**, per
  the spec and the same base as `read_progress.page`. Panels, Chunky and KOReader read page by page over
  this instead of downloading the CBZ; everything else keeps using the acquisition link. Without `maxWidth`
  the original bytes are served (shared cache with the web reader); with it, a JPEG no wider than asked
  (64–2000). Under the account's `opdsEstimatedBookmarks` (below, with the external readers) a page fetched this
  way keeps the reader's place, and reading a chapter through to the end counts as reading it (since v0.108.0).
- **Facets (OPDS 1.2 §7).** `/opds/series` and `/opds/search` carry `rel="http://opds-spec.org/facet"`
  links in four `opds:facetGroup`s -- Sort, Library, Genre, Status -- each with `thresholdCount` (how many
  of *your* series it leaves) and `opds:activeFacet` on the one in force. The matching query parameters are
  `sort` (`updated|title|added`), `library`, `genre` (case-insensitive) and `status`; they combine with `q`
  and with each other, and `next` links carry them. Counts come from the same gated source as the listing,
  so a genre that exists only in a library you cannot open is not listed.

`<updated>` is honest: a series carries its newest chapter's time, a chapter its own, and a feed the newest
of its entries. It used to be "now" on every fetch, which defeated readers' change detection.

**Personal shelves** (since v0.61.0). The root is the reader's own: *Keep reading* (`/opds/continue`: the chapter
Home's Keep reading offers for each series they are reading, newest read first, each a CBZ and a page stream with
`pse:lastRead`), the three series feeds, *Favourites* (`/opds/favorites`, newest favourite first, sixty to a page),
then one entry per List they may read -- their own, and those other members share with the household that show them
at least one series, titled "List · Owner" -- each `/opds/lists/:id`, sixty to a page with a `next` link (a smart list
answered for this reader, in its saved order). Another member's private List, or a malformed id, is **404**. Every
shelf goes through the token's viewer, so its 18+ switch and the account's libraries and age cap apply.

**The cover proxy.** `GET /img/sources/cover?u=<url>&source=<id>&w=400|800|1600` fetches a remote cover
same-origin, resized to WebP, so a Discover tile never loads a third-party image in the browser. `u` is
caller-supplied and is fetched through the SSRF guard: a value that is not an `http(s)` URL, or that
resolves to a private, loopback, link-local or otherwise blocked address at any redirect hop (four at most),
is answered with the grey placeholder image (**200**, not cached) rather than an error, since a bad value
cannot be retried into working; a missing `u` is **400**; a genuine upstream failure is **502**, so the
client can retry the direct URL itself. The only URL fetched **without** that guard is the extension
engine's own thumbnail, `<SUWAYOMI_URL>/api/v1/manga/<id>/thumbnail` — the engine's origin is a private
address on purpose, and its covers are proxied through it. Since v0.37.0 that exemption is one path shape,
not one origin: the URL on the wire is rebuilt from the configured engine base plus the numeric manga id,
and it is fetched only if it round-trips to exactly the origin and path the caller named, so no other path
on the engine (and nothing on any other host) is ever fetched with the engine's credentials, and a redirect
from it is refused rather than followed.

**The automatic banner** (since v0.51.0). `GET /img/series/:id/hero[?ar=tall][&v=<seed>]` is a banner made from
the series' own pages, for a series with no banner of its own: four crops from different chapters, side by side
(1920x640 JPEG), or two by two with `ar=tall` (1080x1440). It is gated as the series' cover is, then answers **404**
for a series that may not have one — a banner of its own (AniList's or an admin's), 18+ by any rule (its own or an
admin's rating, an 18+ library, one of the admin's 18+ genres, an adult source), an AniList lookup not done yet, or a
last try that made none, which is left alone for a week — and **404** when a try made now makes none, so a client
keeps its usual art. Every series in a payload carries `autoHero`: `{seed}` once its banner is made (`v` is that
seed, a cache-buster only), `null` otherwise — not made yet included, so a client asks only for a banner that is
there. `POST /api/admin/series/:id/hero/shuffle` (admin) picks a new seed and makes
the banner with it before switching: `{ok: true, seed}`, or `{ok: false, error: 'not_made'}` with the old banner kept,
or since v0.52.0 `{ok: true, seed, same: true}` when the series' pages give no other banner (a short series whose few
good crops are all on the one it has; nothing changes, and `seed` is the one it had); **409** `not_automatic` for a
series that may not have one. Banners are made one at a time server-wide: by a paced
background pass (twenty minutes after start, then daily), for a series soon after its backdrop is asked for, by
Shuffle, and by this route when its cache misses; the background ones stand aside for a sweep, a repair or the daily
source check.

**A series' backdrop.** `GET /img/series/:id/backdrop` is the blurred, darkened ambient wash of the series' art; with
`style=hero&ar=wide|tall` the real art sharp in the home hero's frame (a banner, or a cover shown whole over a blurred
copy of itself); and since v0.53.0, with `style=banner`, what the series page shows: a real banner -- AniList's or an
admin's -- sharp and uncropped (at most 1920 wide), and for a series without one the same ambient wash of its cover,
which looks bad stretched sharp. `av=<n>` is the art version, a cache-buster.

**Online matches carry the series' name** (since v0.55.7, [#168](https://github.com/AngeloSha/uchiyomi/discussions/168)).
The art a series is shown with when nobody chose any -- AniList's cover and banner, looked up by title the first time
its backdrop is asked for, after an add, or by Admin → Art's backfill (with Kitsu's and MangaDex's) -- and the AniList
entry it is linked to for tracker sync are kept only from an entry named as the series is: one of the entry's titles
(romaji, English, native, a synonym; MangaDex's titles and alternative titles; Kitsu's) must EQUAL one of the series'
names -- its title, an admin's display title, its other names (`GET /api/admin/series/:id/alt-titles`), and those of
the other language editions of its work -- once case, accents, bracketed asides and punctuation are set aside. A
leading *The*, *A* or *An* is ignored only when at least six letters remain; otherwise matching is never by
containment, because a spin-off's name contains its parent's. An AniList entry named so only by a synonym is the last
resort (since v0.103.1): the search's next answers -- six, never a light novel -- are asked for then, and the first
named as the series by its own title (romaji, English, native) is taken instead. An answer that is another work is
stored as the miss a "no match" is, so it is not asked again on every view. `/img/series/:id/thumb` is an admin's cover, else the source's
cover or a checked AniList one, else the series' first page. What was stored before v0.55.7 is held to the same rule
by **Check online matches** (Admin → Settings → Maintenance, above); Health's *Duplicate series* groups only links a person made or
that were checked. `PUT /api/admin/series/:id/art {kind: 'cover', mode: 'first_page'}` makes the series' own first page
its cover for good: the series payload's `overrides.cover` reads `'first_page'` (beside `'upload'` and a pasted URL),
nothing found online is shown or looked up for it -- its banner is made from its pages unless an admin set one -- and
`mode: 'reset'` takes it back to the automatic art, which the choice never changed; `kind: 'banner'` with it is a
**400**. `GET /api/admin/art/overview` marks such a series `first_page: true`.

**Choosing a cover from a source** (series page, admin). `GET /api/admin/series/:id/cover-candidates` answers
`{content: [{sourceId, name, primary, coverUrl}]}`: one entry for every source the series uses that answered, from the
source's own record of the series. Only a usable source is asked -- one switched off, not loaded, cooling down or
failing is left out without a request -- each under its own time budget (a solver-fronted source gets the solver's), all
at once; a source with no picture, or that did not answer in time, is left out too. `PUT /api/admin/series/:id/art
{kind: 'cover', mode: 'source', source}` takes that source's cover: only the source's id comes from the caller (**400**
`bad_source` when the series does not use it, **409** `source_unavailable` when it is not usable now, **404**
`no_cover`, **502** `unavailable`), the server fetches the picture itself through the guarded cover fetch and keeps its
own copy as an upload, so the cover survives the source changing or going away.
```
GET    /img/series/:id/thumb      GET    /img/series/:id/backdrop
GET    /img/series/:id/logo
GET    /img/series/:id/hero
GET    /img/extensions/icon/:pkgName
GET    /img/books/:id/thumb       GET    /img/books/:id/page/:n
GET    /img/lib/series/:id/thumb  GET    /img/lib/books/:id/thumb
GET    /img/lib/books/:id/page/:n GET    /img/sources/cover
GET    /opds                      GET    /opds/series
GET    /opds/series/:id           GET    /opds/search
GET    /opds/opensearch.xml       GET    /opds/book/:id/file
GET    /opds/book/:id/page/:n
GET    /opds/continue             GET    /opds/favorites
GET    /opds/lists/:id
```
`GET /img/books/:id/page/:n?fit=<64..2000>` (and `/img/lib/books/:id/page/:n?fit=`, since v0.74.0, #234) is a page for a
screen that shows it that wide: at most `fit` pixels wide at quality 85, as WebP (or JPEG for a strip too tall for WebP),
or exactly as it is -- its own type and bytes -- when it is already that narrow, animated, unreadable, or no smaller once
re-encoded. The web reader asks for it only under *Fit pages to my screen* (Reader settings, this device, off by default),
at the width each page is shown at in device pixels rounded up to 720, 1080, 1440 or 2000, and for the page as it is above
that. `?w=` is the thumbnails' resize, as before.

### Komga-compatible API (Mihon's Komga extension and tracker)
```
GET    /api/v1/libraries          GET    /api/v1/series
POST   /api/v1/series/list        POST   /api/v1/books/list
GET    /api/v1/series/latest      GET    /api/v1/series/:id
GET    /api/v1/series/:id/books   GET    /api/v1/series/:id/thumbnail
GET    /api/v1/books              GET    /api/v1/books/:id
GET    /api/v1/books/:id/pages    GET    /api/v1/books/:id/pages/:n
GET    /api/v1/books/:id/thumbnail
GET    /api/v1/genres             GET    /api/v1/tags
GET    /api/v1/publishers         GET    /api/v1/authors
GET    /api/v1/collections        GET    /api/v1/collections/:id/series
GET    /api/v1/readlists          GET    /api/v1/readlists/:id
GET    /api/v1/readlists/:id/read-progress/tachiyomi
PUT    /api/v1/readlists/:id/read-progress/tachiyomi
GET    /api/v2/users/me
GET    /api/v2/series/:id/read-progress/tachiyomi
PUT    /api/v2/series/:id/read-progress/tachiyomi
```
Since v0.38.0. Enough of Komga's API for Mihon's **Komga** extension to browse and read this library
and for Mihon's **Komga tracker** to sync reading progress back — the calls the extension makes, including
Komga 1.19's `POST …/list` search forms it browses with now, plus the two tracker calls. How to set
the phone up, and what the sync can and cannot do, is in [USAGE.md](USAGE.md#the-other-direction-uchiyomi-inside-mihon-or-tachimanga)
and [extensions.md](extensions.md#komga-compatible-api); this is the wire contract.

**Authentication** is the one described under *The Komga-compatible surface* above: `X-API-Key`, then
`Authorization: Bearer`, then Basic with the token as the password, else the `UCHIYOMI-SESSION` cookie those
requests mint. Explicit beats remembered: a presented credential that does not resolve is **401** even
beside a valid cookie — `X-API-Key` *The API key is not a valid Uchiyomi API token.*, Bearer *The bearer
token is not a valid Uchiyomi API token. Account sessions are not accepted here.*, Basic *Use an Uchiyomi API
token as the password. Account passwords are not accepted here.*, any other `Authorization` scheme or no
credential *Send an Uchiyomi API token as X-API-Key, as a Bearer token, or as the HTTP Basic password.*; after
ten such failures from one address in five minutes every request from it that presents a credential is
**429** `too_many_requests` *Too many failed API keys from this address. Try again in a few minutes.* with
`Retry-After` until the window ends (no-credential and cookie-only requests are neither counted nor blocked).
A cookie that does not verify (a real Komga's `KOMGA-SESSION`, a tampered or expired value, any spelling other
than the one the server minted — `v1.<tokenId>.<exp>.<mac>`, decimal, no leading zeros) is simply "no
cookie", never a refusal on its own; a cookie that verifies but names a token that is gone — revoked,
expired, owner disabled — is **401** *This session's API token is no longer valid.* A token without `write`
browses and reads but gets **403** `forbidden` on the two `PUT`s, which is what a read-only token in the
extension looks like: nothing syncs in either direction, because Mihon retries a failed push a few times
with backoff, then gives up quietly until the next chapter read. Anything the token's account may not see
is **404**, never **403**. The cookie is set `HttpOnly; SameSite=Lax; Path=/`, `Secure` only over HTTPS (a
LAN install is plain HTTP and the WebView refuses a Secure cookie set over it), `Max-Age` = min(7 days, the
token's remaining life), no `Domain`; it is re-minted when absent, invalid, minted for another token (the
extension's key was changed to another account's — otherwise the tracker's credential-less `PUT` would keep
landing on the old account) or past half its life, and never on a 401. That re-mint needs a credentialed
request, which the API key field sends every time; with username/password the extension only presents the
password after a 401, so a changed password is not noticed while the previous cookie is valid (up to 7
days) — revoke the old token, or use the API key field. `POST /auth/logout` clears the cookie from a
browser too. Every JSON answer carries `Cache-Control: no-store`, because both clients send `max-age=600`
as a request directive against a disk cache and a cached progress `GET` could follow a `PUT`.

**Shapes.** Lists are Spring's page envelope with all nine keys — `content, empty, first, last, number`
(0-based)`, numberOfElements, size` (1–500, default 20)`, totalElements, totalPages` — because the Kotlin
client refuses a missing one, and `last` is true on the final page and on an empty one. Every DTO is padded
with every field Komga's classes declare without a default (the `*Lock` booleans, `titleSort`,
`fileLastModified`, `mediaProfile: 'DIVINA'`, …), and every string that could be null upstream is `''`:
one JSON `null` in a non-nullable field fails the decode of the whole list it sits in. On a chapter,
`sizeBytes` is the file's size on disk (`lib_books.size`; 0 when never stamped) and `size` is Komga's text
for it (`1.5 KiB`, `0 B`), which the extension shows in its default chapter name `{number} - {title}
({size})`.
Every date-time is `yyyy-MM-ddTHH:mm:ss` in UTC with no zone letter and no milliseconds — the extension
parses chapter dates strictly and a trailing `Z` or `.sss` would date every chapter at the epoch — a
required date that is not known is `1970-01-01T00:00:00`, and `releaseDate` is `yyyy-MM-dd` or null.
`metadata.status` maps the stored value, case-insensitively: *Completed*, *Complete*, *Finished*,
*Publishing finished* and *Ended* → `ENDED`; *Cancelled*, *Canceled*, *Dropped*, *Abandoned* → `ABANDONED`;
*On hiatus*, *Hiatus*, *Paused* → `HIATUS`; *Ongoing*, *Publishing*, *Releasing* → `ONGOING`; anything else
goes out upper-cased with spaces as underscores (empty stays empty), which the extension shows as *Unknown* —
never a guessed *Ongoing*. The `status` filter runs the same table the other way, so `status=ENDED` finds a
series stored as *Completed*. On a chapter, `number`, `metadata.numberSort` and
the progress endpoint's numbers are **one quantity**, the override-aware chapter number, unrounded: the
extension makes it the chapter number and Mihon compares and `PUT`s it back in that unit; `metadata.number`
is the display string — `1–7` for a file holding chapters 1 to 7 (since v0.55.2), whose `numberSort` is its start,
1. The progress endpoint counts such a file's end: finished, it ends the run at 7, and `maxNumberSort` reaches 7. The scanlation group rides as an author with role `translator`, which the extension
turns back into the scanlator. `media.status` is `READY` for a chapter whose file is on the server and
`ERROR` for a tombstone (both `READY` under *ghost chapters* below). The full field lists are in [`openapi.yaml`](../bff/openapi.yaml) under
`KomgaSeries`, `KomgaBook`, `KomgaPageDto`, `KomgaReadProgressV2` and `KomgaUser`, and
`bff/test/komgaContract.test.ts` pins the required-field lists copied from the two clients' sources.

**Browsing.** `GET /api/v1/libraries` is the extension's log-in probe and its Libraries filter — the grants
and the age cap apply, and an 18+ library is listed only to a token minted with `showAdult` (`root` is empty,
`unavailable` false). `GET /api/v1/series` takes `search` (empty = none), `page` (0-based), `size`,
`unpaged`, `sort` (`metadata.titleSort | name | createdDate | lastModifiedDate | relevance | random`, then
`,asc|desc`; the extension's Popular is `metadata.titleSort,asc` and its Latest `lastModifiedDate,desc`;
`relevance` and anything unknown are title order), and the filters `library_id`, `status`, `genre`, `tag`,
`publisher` (the extension joins several values with commas in one parameter), `read_status`
(`UNREAD | IN_PROGRESS | READ`, repeated) and `author` (`name,role`, repeated) — both the comma-joined and
the repeated form are accepted for every one of them and flattened. `tag` filters genres and `publisher` the
author field, since that is where the DTO presents them; `status=ENDED` also matches *Completed* and
friends. A filter the query cannot express is **400** `unsupported_filter`, never silently widened.
`POST /api/v1/series/list` (since this release, #452) is the same list in Komga 1.19's form, which the current
extension's Popular, Latest and search call — without it the whole source view was a 404 while chapters kept
reading: the pageable (`page`, `size`, `sort`, `unpaged`) in the query, the filters as `{ condition,
fullTextSearch }` in the body. `condition` is Komga's `allOf` / `anyOf` tree of `{ <key>: { operator, value } }`
leaves with `is` or `isNot`: `libraryId`, `readStatus`, `seriesStatus` (the `status` synonyms), `genre`, `tag`
(genres), `publisher` and `author` (`{ name, role }`; both the author line, the role dropped), and `deleted`
`isFalse`, which restricts nothing; null-valued keys are ignored, and `fullTextSearch` loses the backslashes the
extension adds to escape Lucene's reserved characters. Anything else — `collectionId`, another operator, a tree
deeper than 6 or larger than 128 nodes — is **400** `unsupported_filter`. `POST /api/v1/books/list` is the Books
type's form of `GET /api/v1/books`, and only a library condition narrows it (anything else is **400**). Both are
reads: a read-only token may call them.
`/api/v1/series/latest` is that list with the sort forced (PR #51 exposed it; the extension never calls it).
`GET /api/v1/series/:id` resolves by id — visible, not browsable, so a series in an 18+ library the token
does not list still answers — and carries the account's real `booksReadCount / booksUnreadCount /
booksInProgressCount`, which Mihon turns into *Unread / Reading / Completed*. `GET /api/v1/series/:id/books`
is the chapter list, ordered by the override-aware number then file; the extension asks
`unpaged=true&media_status=READY&deleted=false`, where `unpaged` is one page of everything — `size` is the
chapter count (at least 1), `number` 0, `first` and `last` true, `totalPages` 1 (0 for an empty series), and
no 500 cap, so a 600-chapter series comes back whole; the paged form (`page`, `size`) stays capped at 500 —
and `media_status=READY` leaves tombstones — chapters deleted from the server, whose page list is empty —
out of the **list** only; they still count for progress. `GET /api/v1/books/:id/pages`
numbers pages from **1**, as Komga does and as the extension puts them in the image URL, and
`GET /api/v1/books/:id/pages/:n` serves the original bytes (**400** `bad_page` below 1; `?convert=png` is
accepted and ignored), the same bytes and cache as `/img/lib/books/:id/page/:n`; the two thumbnails are the
same bytes as their `/img/lib/…/thumb` twins (`?w=800|1600` on the series cover). Every image is served
`Cache-Control: private` — the whole image cache is, since this release, because those bytes are authorised
per viewer and `public` told a shared proxy they were the same for everyone. `GET /api/v1/books` (the
extension's Books type) lists every chapter the credential may list, a page at a time, by series title then number,
with `search` (a chapter's or its series' name), `library_id` and `media_status=READY` (since v0.61.2, #204; it was
always an empty page): its `totalElements` is the library's chapter count, which Homepage's Komga widget shows. `genres` and
`authors` (each `{name, role: 'writer'}`) are real over the browsable series; `tags` and `publishers` are
`[]`; `collections`, `collections/:id/series` and `readlists` are **empty pages** on purpose — a collection
would name series this credential's cap or grants hide, and an id is a disclosure — and `readlists/:id` and
its progress are **404** in both directions. `GET /api/v2/users/me` is Komga's UserDto for the token's
account: `email` is the username, `roles` `['USER']` or `['ADMIN', 'USER']`, `sharedAllLibraries` /
`sharedLibrariesIds` from the grants, `ageRestriction` `{age, restriction: 'ALLOW_ONLY'}` from the cap or
null.

**Progress.** `GET /api/v2/series/:id/read-progress/tachiyomi` counts every chapter of the series (tombstones
included — members' history refers to them), reports `lastReadContinuousNumberSort`, the number of the last
chapter in the **leading** run of completed chapters ordered by the override-aware number (chapters 1, 2 and
4 read reports 2; nothing read reports 0, and so does a run that ends on — or starts with an unread —
number-0 chapter, which the protocol cannot express), and `maxNumberSort`, the highest chapter number;
**404** unless the series is visible to the token's account. `PUT` with `{"lastBookNumberSortRead": n}` (a
finite number from 0 to 1 000 000 000, else **400** `bad_request` *lastBookNumberSortRead must be a finite
number between 0 and 1000000000.* — the value is bound as a Postgres `real`, and 1e300 used to be a 500)
marks every not-yet-completed chapter whose number is ≤ n completed in one statement —
page moves to the chapter's page count and never backwards, chapters already completed are untouched and
nothing is ever un-marked, because the protocol has no unread — answers **204**, is idempotent, and pushes to
AniList / MyAnimeList / Kitsu once, only when something changed (Mihon `PUT`s on every bind and refresh, so a
library update of two hundred bound series would otherwise have been two hundred remote mutations). `n ≤ 0`
is a no-op **204**: a fresh bind sends `0.0`, and a chapter numbered 0 (*Extra*, *Oneshot* — any file without
a digit) must not be marked read by it; Mihon never reports a chapter it read as 0, so nothing is lost. The
first real sync (n ≥ 1) marks a number-0 chapter read on both sides, as Komga does; only the bind-time 0 is
ignored. No
reading event is written, so a sync from the phone does not count towards streaks, the leaderboard or
Wrapped, exactly like the app's own bulk mark-read. Needs the `write` scope.

**Notice chapters** (opt-in, *Settings → Notice chapters*, `hideNoticeTypes`, off by default). Many sources post
announcements as a short chapter numbered after the latest with a fraction (100.5). For a series that hides them,
every such chapter of 3 pages or fewer (with *Only hide short ones* off, since v0.55.3, every chapter numbered with a
fraction) is absent from this API: not in `/api/v1/series/:id/books`, a 404 by id,
not counted in `booksCount` or the read counts, and not a ghost. `readProgressV2`'s run skips them, so an unread
100.5 does not stop `lastReadContinuousNumberSort` at 100. Switching it off lists them again on the next request.
See *Notice chapters* above.

**Ghost chapters** (opt-in, *Settings → Show missing chapters in Mihon*, `komgaGhostChapters`, off by
default). Mihon takes a series' chapter total from the list this API answers, so a library running the
read-chapter cleanup was telling the trackers a thousand-chapter manhwa had one chapter, a series held under a
chapter floor reported only the part above it, and a followed series nobody has fetched reported no chapters
at all. Turned on, `GET /api/v1/series/:id/books` also lists the chapters this server does not hold: the
**tombstones** it stops filtering out (`media_status=READY` no longer excludes them), and the **ghosts** —
numbers the sources listed at the last check with no chapter row at all, from `series_listing`, whatever the
reason they are absent, the chapter floor included. They are merged into the ordinary chapter order by number,
not appended. Since v0.50.0 a `covered` number — another site's split of a chapter this server holds — is not a
ghost: the reader has the chapter, and Mihon could neither fetch it nor clear it.

The narrower v0.55.8 **Show deleted chapters as ghosts** setting (`deleted_as_ghosts`) exposes deliberate
tombstones in the same not-downloaded form even when the broad Komga ghost switch is off; `missing` and
`rescan_missing` evidence stays excluded. One absent-book predicate now governs the series list, one-book detail,
page list, page bytes and thumbnails: any tombstone a setting exposes is `READY`/not downloaded in both list and
detail, returns an empty page list, and has no page or thumbnail bytes. The web's hidden-ghost control likewise counts
both source ghosts and deliberate tombstones, so a saved hide preference can never hide the control needed to reveal
them.

A ghost's id is `g_<series id>~<number>`, the decimal point kept as a point (chapter 10.5 is `g_s_…~10.5`).
The separator is a `~` and not a `_` because `g_s_x_1_5` reads equally as series `s_x` chapter 1.5 and as
series `s_x_1` chapter 5, and a parser would have to guess; `~` occurs in neither half, and it and `.` are
both RFC 3986 *unreserved*, so the id survives a URL path segment unencoded. It carries its series so the
ordinary visibility gate applies to it, and a ghost id for a series the token cannot see is **404**, like
everything else. Both kinds report `media.status: READY` — the extension asks for `READY` and filters nothing
itself, so anything else would simply hide them — with `media.pagesCount` 0 (a ghost never had pages and a
tombstone's are gone, so neither advertises any) and `size` the literal text **`not downloaded`**, which the
default chapter-name template `{number} - {title} ({size})` renders as *1041 - Chapter 1041 (not downloaded)*
in the list, before anyone taps it. They cannot be opened: `GET /api/v1/books/:id/pages` is `[]` for both (a
tombstone's pages are gone and a ghost never had any), so Mihon shows its own empty-chapter error, and a
ghost's `pages/:n` and `thumbnail` are **404**. Deliberately not a placeholder image — Mihon marks a chapter
read once it is viewed, which would corrupt the very progress this exists to fix.

On the progress endpoint a ghost always raises **`maxNumberSort`** — the chapter total the tracker reports,
and the whole point of the switch. Since v0.43.0 a ghost can also be **marked read** (from the series page,
`POST /api/series/:id/listing-progress` above, or by the phone's own `PUT`), and a mark moves two more things,
for the reader who made it only:

- **The counts are engaged-only.** Mihon picks the tracker status with `when (booksCount) { booksUnreadCount ->
  UNREAD; booksReadCount -> COMPLETED; else -> READING }`. Counting every ghost for everyone would make
  `booksReadCount == booksCount` unreachable for a reader who never touches one, so a series they finished
  could never be *Completed* again. So `booksCount` and `booksUnreadCount` stay over the chapters this server
  has rows for, tombstones included — unless this reader has marked at least one of the series' *current*
  ghosts, in which case the counts include every ghost (marked ones read, the rest unread) and *Completed* is
  reached by marking the rest. Two kinds of mark deliberately do not count here: one on a number the listing no
  longer has, and one the **phone's own `PUT` wrote** (below) — Mihon sends that `PUT` on every bind and
  refresh, so a mark it created is this server's answer echoed back rather than anything the reader did, and
  treating it as engagement would take a series they had finished out of *Completed* with nobody having marked
  anything. Neither can make a finished series *Reading* again. `GET /api/v1/series/:id` then reports the same
  `booksCount`, so its four counts always add up.
- **`lastReadContinuousNumberSort` is the higher of two walks.** The first is v0.42.0's: a ghost is
  **skipped**, never breaking the run, so one never-fetched chapter 5 cannot pin a reader at chapter 1000 back
  to 4 and drag the tracker there on the next sync. The second treats ghosts as chapters: a marked one extends
  the run, an unmarked one breaks it — and a marked one extends it only when no whole number is missing before
  it, because a listing is only what the sources list (a licensed middle, a source starting at 200). The answer
  can therefore never fall below what v0.42.0 reported, and it rises only through a *contiguous* run of marks:
  real chapters read to 10 plus one mark on 1000 still reports 10.

With the switch on, a `PUT` of `lastBookNumberSortRead: n` also marks every listed ghost at or below `n`, so
the phone and the series page agree (the phone already shows those rows read); it writes no reading event.
Those marks do not make the reader *engaged* (above), and the `PUT` pushes to AniList, MyAnimeList or Kitsu
only when it moved real reading progress or marked a chapter **above everything this reader has finished here**
— a phone that has ticked chapters the server never fetched is telling it something new, while a refresh
echoing back the run it was just given is not, and pushing for that fired one remote write per bound series
every time the ghost setting was turned on. With the switch **off**, marks are never read
and never written here and every answer is byte-identical to v0.42.0. Tombstones are real rows with real
progress attached and were always counted correctly. Nothing else outside `/api/v1` and `/api/v2` changes:
the web app, OPDS and the offline manifest list what is on disk exactly as before.

---

# Single sign-on (OIDC)

Uchiyomi can sign people in through an identity provider you already run: Authentik, Authelia, Keycloak,
Pocket ID, Zitadel, or any other OpenID Connect provider.

SSO is **additional** unless you choose otherwise. Local accounts, 2FA, lockout and session revocation all keep
working exactly as before, so you are not locked out if the identity provider is down. A server on the internet that
signs everyone in through its provider can make it the **only** way in: see [SSO-only mode](#sso-only-mode) below.

## Setting it up

In your identity provider, create an OAuth2/OpenID Connect application with:

- **Redirect URI**: `https://your-server/auth/oidc/callback`
- **Grant type**: authorization code (PKCE is used automatically)
- **Scopes**: `openid profile email`

Then set these on the `uchiyomi` container and restart it (`yomi-bff` if you run the development stack):

```yaml
environment:
  OIDC_ISSUER: https://auth.example.com/application/o/uchiyomi/
  OIDC_CLIENT_ID: your-client-id
  OIDC_CLIENT_SECRET: your-client-secret
  OIDC_NAME: Authentik          # the name shown on the button
```

`OIDC_ISSUER` is the base URL that serves `/.well-known/openid-configuration`. If SSO doesn't appear on the
login screen, that URL is usually the reason: fetch it yourself and check it returns JSON.

A **Continue with …** button appears on the login screen once the issuer and client id are set. Nothing else
changes until someone uses it.

## Who is allowed in

By default, signing in through the identity provider only works for people who already have a linked account
here, which is the safe default but means nobody can get in yet. Pick one of these:

```yaml
  OIDC_LINK_BY_USERNAME: "true"   # adopt the existing local account with the same username
  OIDC_ALLOW_SIGNUP: "true"       # create an account the first time someone signs in
```

An account made this way starts with **Admin → Members → When someone signs up**: which libraries it can open, an age
limit and downloads, set before anyone signs in (`newMemberDefaults`, under [Admin](#admin)). Left unset, it opens every
library.

`OIDC_LINK_BY_USERNAME` is what you usually want on a server whose users already exist. The first time
someone signs in through SSO, their existing account is adopted: same account, same reading progress,
favorites and history, now reachable through the identity provider as well as their password. An account
already linked to a different SSO identity is never taken over.

Optionally map admin rights from a group:

```yaml
  OIDC_ADMIN_GROUP: uchiyomi-admins
```

When set, roles follow the identity provider on every sign-in: in the group means admin here, out of it means
an ordinary user. Leave it unset to keep managing roles in the admin panel.

## Linking an account that already exists

*Link to …* in **Profile → Account**, under *Single sign-on* (since v0.63.0), sends the person to the provider and links the
identity they sign in with to the account signed in on that browser: same account, same reading history, now
reachable through the provider too. One identity is never linked to two accounts (*already linked to another account
here*). This is how an install moves its existing accounts to SSO before turning on SSO-only mode, without
`OIDC_LINK_BY_USERNAME`'s trust in usernames.

## SSO-only mode

For a server reachable from the internet, the provider can be the only way in (since v0.63.0):

```yaml
  AUTH_MODE: oidc-only
  OIDC_BOOTSTRAP_ADMIN_SUB: 0e6f2a52-…   # a new server's first admin: their subject (`sub`) at the provider
```

- **No passwords at all.** First-run setup, password sign-in, sign-up, password change and two-factor are not served —
  not refused, absent — so there is nothing to guess at, rate-limit or watch. The sign-in screen shows the provider's
  button alone. Two-factor, lockout and password rules are the provider's job.
- **The first admin comes from the provider.** On a server with no account, the first sign-in of the subject
  `OIDC_BOOTSTRAP_ADMIN_SUB` names becomes its admin; without it, the first sign-in from someone in
  `OIDC_ADMIN_GROUP` does. Anyone else first is told the server is not set up yet. There is no "first visitor
  becomes admin" window.
- **Accounts come from the provider.** With `OIDC_ALLOW_SIGNUP: "true"`, anyone the provider lets in gets an account
  the first time they sign in, so decide who in the provider (restrict the application to a group). Each one starts
  with what **Admin → Members → New accounts** sets: libraries, an age limit and downloads. Without it, only accounts
  already linked can sign in. **Admin → Members** makes no account and resets no password in this mode.
- **An account is its provider identity alone.** `OIDC_LINK_BY_USERNAME` is refused at startup.
- **Existing installs.** At every start the log lists the accounts that have no link and so can no longer sign in.
  Link them first, in the default mode (above), or let each person sign in through the provider for a new account.
- **Roles.** With `OIDC_ADMIN_GROUP` set, roles follow the provider at every sign-in, but never take the server's
  last admin away from being one.
- **Locked out?** If the provider is down or misconfigured, set `AUTH_RESCUE_ADMIN` to the username of an admin
  account with a password and restart: password sign-in reopens for that one account, and the sign-in screen says so.
  It is logged at every start and at every rescue sign-in. Remove it once SSO works again. Its 2FA, if it has one,
  is still asked for.

The server refuses to start in a configuration that cannot work — a typo in `AUTH_MODE`, no provider, linking by
username, or a new server with no way to make its first admin — and says which in its log. Sessions already
signed in keep working; Uchiyomi Desktop ignores the mode.

Not sure of your subject? Start the server with `OIDC_ADMIN_GROUP` alone, or sign in once: a new server that refuses a
first sign-in logs the subject it came with, ready to copy into `OIDC_BOOTSTRAP_ADMIN_SUB`. (In Authentik, the
provider's *Subject mode* decides what that subject is.)

## Notes

- Boolean settings read the actual word, so `"false"` means false.
- The ID token's signature is verified against the issuer's published keys on every sign-in, along with its
  issuer, audience, expiry and nonce.
- SSO sessions appear in **Profile → Account → Active sessions** as a device named "SSO" and can be revoked like any other.
- Signing in through SSO does not ask for a second factor here; your identity provider is responsible for
  that. Local password logins still use Uchiyomi's own 2FA.

Nightly local cover-title generation has separate default-off generation and available-checks application switches.
The durable run/status/cancel APIs, private14-day review retention and source/model fingerprint behavior are described
in [Nightly cover titles](cover-title-batch.md). Status reads do not start inference or metadata discovery.


### Account-owned libraries and external readers

```text
GET /api/personal/privacy
PUT /api/personal/privacy
GET /api/personal/private-series
GET /api/series/{id}/privacy
PUT /api/series/{id}/privacy
POST /api/series/{id}/private-management
GET /api/external-readers
PUT /api/external-readers
POST /api/admin/import/batches/{id}/confirm
POST /api/admin/import/batches/{id}/skip
GET /api/v1/kosync/users/auth
POST /api/v1/kosync/users/create
GET /api/v1/kosync/syncs/progress/{document}
PUT /api/v1/kosync/syncs/progress
```

Private additions use `visibility: private`; owner IDs are inferred from authentication. Existing shared content remains shared, and the account default starts off. A private copy has independent files/identity; it never implicitly reuses a shared copy. Owner-only management supports reversible removal and restoration. Permanent deletion requires an already removed, never-published private copy and explicit confirmation. This is server access control, not end-to-end encryption against the server operator.

KOReader custom server: `https://your-server/api/v1/kosync`, Binary matching, API token as username and any dummy password. Give its token read/write scopes. A read-only token may pull but cannot push. Revocation/expiry and account/library restrictions apply. Documents not yet hashed or with ambiguous editions cannot update canonical progress. Hashing is bounded and follows scans. EPUB positions are preserved without inventing page boundaries.

`externalReadingStats` and `opdsEstimatedBookmarks` are separate opt-ins, both off. Explicit small completion transitions can contribute counts at sync time, without estimated duration, streaks, badges or household ranking. First binding, bulk catch-up and duplicate delivery stay silent. Existing Incognito behavior remains private position with no events or tracker writes.

OPDS page streaming (`opdsEstimatedBookmarks`; since v0.108.0, [#377](https://github.com/AngeloSha/uchiyomi/issues/377)): a `GET /opds/book/:id/page/:n` answered **200** at reading size — `maxWidth` absent, blank, the unfilled `{maxWidth}`, or 600 and up; narrower is a thumbnail and is ignored — moves the account's estimated place in that chapter, which the feed gives as `pse:lastRead` where the account has no real progress there. The fetch that first reaches the last page (`pse:count`) completes the chapter when its sitting — the chapter's counted fetches with no gap of six hours — reached at least half the pages going forward and began at least max(20 s, 0.5 s × pages) earlier. So a preload of every page, a jump to the end or a run of thumbnails never completes one, and a reader that loads ahead may complete one a few pages early. Pages before the end stay estimates. A completion is written as a KOReader one is: the furthest page, never downgraded, a tracker push, and under `externalReadingStats` one `reading_events` row with `origin: "opds"` (which `GET /api/external-readers` counts in `byReader`, `[{origin, chapters}]`); Incognito keeps the place and completion privately and writes neither. It is marked as inferred, and the read-chapter cleanup deletes no file on an inferred completion until a real one replaces it: the web reader's, a KOReader push, or Mark read.

Image chapter uploads keep `POST /api/library/upload`: select `images=1`, a `.cbz` chapter `name`, and either a visible `seriesId` or `fresh=1&title=...`. Send ordered multipart `pages` files. Validation and configured upload/free-space limits apply; publication never overwrites an existing file. New-series `visibility`/`libraryId` are authenticated choices; existing-series uploads inherit its scope.

Reviewed imports remain admin-only and account-owned. A mixed batch uses its destination as a default; validated remote private flags force those rows into the owner’s private scope. `POST /api/admin/import/batches` also accepts `{continueFrom: completedBatchId}` to idempotently create/reuse the next saved batch after reload. Bulk skip uses the route above. Candidate responses include `tracker_links`, `content_scope`, `ambiguous`, `auto_ambiguous` and `auto_matched_via` (and, since v0.108.0, `read_to` and `marked_read`); batch responses include `remainingCount`, `nextBatchId` and `canContinue` (and `mark_read`). Progress imported with `markRead` is the owner's alone and keeps each series' privacy: a private entry's chapters are marked on its private copy. Legacy skips are attributed only where retained owned batches establish their source; unattributable old records are retained without applying them to other accounts.

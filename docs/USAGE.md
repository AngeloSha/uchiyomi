# Uchiyomi — User Guide

> 🌐 The tour, the reader on phones and tablets, and the downloader explained: [uchiyomi.com](https://uchiyomi.com) · [manga reader](https://uchiyomi.com/manga-reader) · [manga downloader](https://uchiyomi.com/manga-downloader).

Everything you can do in Uchiyomi, screen by screen. To install it see [INSTALL.md](INSTALL.md); for
environment variables see [CONFIGURATION.md](CONFIGURATION.md).

- [1. First run & setup](#1-first-run--setup)
- [2. Signing in](#2-signing-in)
- [3. Your library](#3-your-library)
- [4. A series & its chapters](#4-a-series--its-chapters)
- [5. The reader](#5-the-reader)
- [6. Discover & add new series](#6-discover--add-new-series)
- [7. Sources: extensions, add-a-site and MangaDex](#7-sources-extensions-add-a-site-and-mangadex)
- [8. The admin panel](#8-the-admin-panel)
- [9. Security: 2FA, sessions, password](#9-security-2fa-sessions-password)
- [10. Tracking: AniList, MyAnimeList, Kitsu and MangaUpdates](#10-tracking-anilist-myanimelist-kitsu-and-mangaupdates)
- [11. Install as an app & offline](#11-install-as-an-app--offline)
- [12. Backups & restore](#12-backups--restore)
- [13. Troubleshooting & FAQ](#13-troubleshooting--faq)
- [14. Uchiyomi Desktop](#14-uchiyomi-desktop) — the Windows and macOS app (beta), now in [its own guide](DESKTOP.md)
- [Uchiyomi for iPhone and iPad](IOS.md) — beta setup, Actions-built IPAs, optional AltStore source, offline reading and device acceptance

---

## 1. First run & setup

> 💻 **Using the Windows or Mac app?** Its first launch is different: it asks whether to run everything on the
> computer or connect to your server, and on the computer there is no setup at all. That is all in
> **[the desktop guide](DESKTOP.md)**; this section is about a server.

```bash
docker compose up -d         # no config needed — secrets are generated automatically
```

> **Updating later:** run `docker compose pull` *before* `docker compose up -d`. Without the pull, Docker
> keeps using the `:latest` image it already has and you stay on your installed version silently.

Open the app at your `PUBLIC_ORIGIN` (e.g. `http://localhost:8080`) and **create your admin account in the
browser** on first run (the first account created becomes the server admin). To read an existing collection,
point `LIBRARY_PATH` at it first (`cp .env.example .env`, set `LIBRARY_PATH=/path/to/your/manga`, then
`docker compose up -d`). Your library can be laid out however you already keep it: a folder counts as a series when it directly
contains chapters, at any depth, and its subfolders with chapters are series of their own (see *What counts as a series*). Each chapter is a `.cbz`, a `.cbr`, or a folder of images (an archive may
carry a `ComicInfo.xml` for metadata).

**Bringing a library over** (since v0.55.4, [#158](https://github.com/AngeloSha/uchiyomi/issues/158)): a new
server opens on an empty library, and the empty **Library** and Home's **Welcome to Uchiyomi** both lead with **Import
your library** — from a Mihon or Tachiyomi backup, a MangaDex list, your AniList, MyAnimeList or Kitsu list, or pasted
titles; it opens the import page described under *Sources* in section 8 — and **Find series in Discover** beside it.
An admin sees both; someone who may add series sees Discover; anyone else is told to ask whoever runs the server.
Later, an admin finds the import as **Import a list** in the Library's header, beside where you add series, or by
typing *import* in search.

Prefer a CLI-seeded admin? Run `bash scripts/setup.sh` from a clone instead — it generates the secrets, creates
the admin from a password you type, fixes volume ownership, and starts the development stack (`yomi-app`,
`yomi-db`, `yomi-suwayomi`, `yomi-flaresolverr`). `yomi-app` is the same single container the install ships,
built from source.

For a source checkout, the development database stays on its existing PostgreSQL 15 image. A fresh volume
now finishes initialization with the image's own bootstrap role before creating Uchiyomi's `yomi` database;
existing volumes retain their data and configuration. If an earlier first start failed before creating that
database, see the recovery notes in [Contributing](../CONTRIBUTING.md#tests) before touching its volume.

---

## 2. Signing in

![Login](shots/login.webp)

> 💻 **In the desktop app** on the computer itself there is no sign-in screen: it opens signed in. Connected to
> your server, it shows your server's own sign-in page, exactly as below
> ([desktop guide](DESKTOP.md#4-connect-to-your-own-server)).

**In the iPhone or iPad app**, tap **Sign in** to open your server in the iOS sign-in sheet.
Choose **Sign in with a passkey** if you have one, complete any two-factor check and confirm **Continue as**.
Passwords can also suggest the login saved for that server. To choose another server first, tap the
address below the Uchiyomi logo. [iOS setup and server requirements](IOS.md#compatible-server)

**Signing in with your own identity provider.** If the admin has configured OIDC, a **Continue with …** button
appears under the password form and you can sign in with Authentik, Authelia, Keycloak or anything else that
speaks OpenID Connect. Local accounts keep working alongside it, so a provider outage can never lock you out.
Setup is in [docs/api.md](api.md#single-sign-on-oidc).

**A server that signs in through its provider only** (since v0.63.0, `AUTH_MODE=oidc-only`) shows that button and
nothing else: there are no passwords on it at all, and it says *This server signs in through … only*. Your first
sign-in there may make your account, if the server lets new people in. If it says *This server isn't set up yet*, its
admin has not signed in for the first time yet. An account you already had keeps working once you have linked it
(**Profile → Account**, below).

![Continue with SSO](shots/login-sso.webp)

Log in with the username/password you set in `setup.sh` (the first account is `admin`). If you've turned on
two-factor auth, you'll be asked for your 6-digit code (or a recovery code) after the password.

**Sign in with a passkey** lets you choose a saved account without typing a username or password. You may
also see passkeys in the username field's AutoFill suggestions. Use the same HTTPS address where you set up
the passkey. You can cancel the prompt and use your password instead. Both methods ask for your second
factor when you have one.

**Creating your own account** (since v0.61.0). When the admin has turned on **Admin → Settings → Server → Open registration**,
the sign-in form offers **Create an account** under it: a username (letters, numbers, `.`, `_` and `-`), a password
of at least 8 characters, typed twice, and you are signed in as a member. A name someone already has is taken,
whatever its capital letters: with `admin` here, `Admin` is taken too. What a new account can open (which
libraries, an age limit, downloads) is the admin's choice, under **Admin → Members → When someone signs up**. With the
switch off there is no such link, and accounts come from the admin (**Admin → Members**). The desktop app never offers
it.

On a supported browser at the server's configured HTTPS address, **Your account is ready** gives you a
chance to **Create a passkey**. Keep the suggested name or choose one you'll recognize, then follow your
device's prompt. You won't need to type your password again for this step. Choose **Not now** to continue
without a passkey. Your password still works either way, and you can always add a passkey in
**Profile → Account**. If you started in the iOS app, you'll still confirm **Continue as** before returning to it.

**Profiles without a password.** A household can give the children, or anyone who reads on the family tablet, a
profile of their own that opens without a password, with its own progress, favourites and history. Tap your profile
photo, then **Switch profile**: the profiles you manage are a tap away, and **Sign in with another account** takes you
back to this screen. They open from your home network only. From anywhere else, on mobile data or a friend's Wi-Fi,
only an account with a password (or single sign-on) gets in, and a profile without one stops at its next request
until you are home again: the sign-in screen then says *This profile opens from home only*. Signing out of the account
you switched from closes the profiles opened from it on that device. Which networks are home is set in **Admin →
Settings → Server → Home network**: by default the private networks your router hands out (192.168.x, 10.x, 172.16–31.x),
or the networks you write there, or none. The same place names the reverse proxies allowed to say who is connecting, and
lists the address the server sees for each signed-in device, at home or outside, so a proxy that hides everyone behind
its own address shows. Behind a reverse proxy, write its address in **Trusted proxies** (the page offers it when you
reach the server through one): until then nobody behind the proxy counts as at home. Through a Cloudflare Tunnel nobody
does: at home, open the app by its local address or a local DNS name. `LOCAL_NETWORKS` and `TRUST_PROXY`
in the environment outrank the page ([Configuration](CONFIGURATION.md)).
An admin can also turn on **Admin → Settings → Server → Choose a profile at home**: at home, the sign-in screen then
lists those profiles under *Who is reading?*, a tap each, with nobody else signed in first. From outside it lists
nothing.
> 💻 **In the desktop app** the computer's owner adds these profiles under **Profile → Account → Profiles** and switches
> to one with **Switch profile**; **Back to my account** returns to the owner. The desktop app is home, so they always open
> there.

**Remember on this device.** Tick it under the password when you sign in, and this device keeps you: the sign-in
screen lists you under *On this device*, and the others signed in here find you under **Switch profile**, a tap away
without your password, for as long as your session lasts. **Sign out** forgets you on this device; **Sign in with
another account** keeps you remembered. An admin is asked for the password again after 12 hours. Nothing is
remembered unless you tick it, so a shared tablet keeps nobody by default.

---

## 3. Your library

![Library](shots/library.webp)

The **Library** tab is your whole collection. Since v0.60.0 a **toolbar** sits above the grid: **Search your library**
(narrows the shelf by title, and since v0.100.0 by author too, filters and sort kept), the **Sort** key, the **Comfortable / Compact / List** switch (remembered
on each device), **Select** and ✦ **Surprise me**. Every way to narrow it lives in one filter panel: which library, read
state, publication status, format and genre. On a laptop the panel sits down the left of the grid; on a phone it opens
from **Filters** in the toolbar. Since v0.60.0 its choices are rows rather than chips: each with its own mark (a ring
that fills for read state, a sign for status, the source's icon, a cover mosaic for formats and genres), its count, and
a tick when it is on. Tap a section's name to fold it; a folded section still names what it filters by, and the folds
are remembered on each device (**Any source** starts folded). Genres are listed biggest-first with
how many series each holds, and formats (Manhwa, Manhua, Webtoon…) are kept separate from moods like Horror
and Romance. Picking two genres shows series that are in **both**. With more than one source in the
library, two more sections appear: **Main source** shows the series added from a source, and **Any source**
the series that read from it at all, as their main source or a followed one. **Main source** ends on **No source**
(since v0.55.1, [#149](https://github.com/AngeloSha/uchiyomi/issues/149)) while some series have no main source —
folders you added by hand, and anything never matched to a site — and then appears with a single source too. For a
source that went away, or for the series with none, an admin can filter by it under **Main source**, then **Select** →
**Select all** → **More** → **Find other sources** (section 4); *Select all* takes what the grid has loaded, so scroll
to the end first. Each cover shows a **NEW** ribbon when
there are unread chapters, and since v0.60.0 a thin bar along its bottom edge for how much of it you have read (the
accent colour once you have read it all). Changing a sort, a filter or the search keeps the grid on screen until the new
one has arrived, and a library that fails to load says so, with **Try again**. Click a cover to open the series. The ✦ **Surprise me** button picks one at random from whatever the
filters currently show.

Since v0.55.8 ([discussion #150](https://github.com/AngeloSha/uchiyomi/discussions/150)), the sort you pick —
**Updated**, **Newest**, **A–Z**, **Most unread** and, since v0.58.0, **Most popular**, **Top rated**, **My rating**,
**Most chapters**, **Recently read** and, since v0.61.0, **Releasing soon** (section 4, *When the next chapter is
likely*), grouped in the toolbar's **Sort** menu since v0.60.0 — becomes this account's
Library default on every device, and so does its order: since v0.60.0 every sort runs both ways (*Newest first* or
*Oldest first*, *Most first* or *Fewest first*, *A–Z* or *Z–A*). Most popular and Top
rated come from AniList (how many people list a series there, and its score), for every series linked to its AniList
entry; the rest sort after them until they are linked. With one of the new sorts, each card says the number it is
sorted by. Your own stars stay as they are — **My rating** sorts by them — and the series page shows AniList's score
beside them. Home has a **Most popular in your library** rail (its **See all** opens the Library sorted that way). A valid
`sort` in a shared Library URL wins for that visit without changing the saved default; only clicking the sort control
saves one. The grid stays in the order you picked if saving fails, while the former default is kept for the next visit.

On a computer the menu is a slim sidebar down the side (since v0.65.0): **Home** (a daily-pick hero + "For you"
rails), **Library**, **Lists**, **Discover**, **Reading history**, **Moments**, **Offline** and **Admin**. Rest the
pointer on it, or Tab into it, and it opens with their names. The top bar holds search, the **Updates** bell and your
profile; **Check for new chapters** is a key on **Updates**. On a phone the bar along the bottom has **Home**,
**Library**, **Search**, **Discover**, **Offline** and **You**.

**Customize Home** (since v0.66.0): the key at the end of the greeting's line lists Home's rails — *Keep reading*,
*For you*, *New episodes*, your lists and the rest — each with arrows to move it up or down (or drag a row to where it
belongs, see *Dragging to reorder* below) and a switch to hide it.
Home follows at once, and the arrangement is saved to your account, so your other devices open the same Home; **Reset**
puts the original order back. Your lists move together as one rail, and which lists those are is still chosen on
**Lists** (the sheet's **Choose lists** goes there). A hidden rail isn't fetched at all.

**Take something off Keep reading**: right-click a card in *Keep reading* (press and hold on a phone, or use the ⋯ that
appears on a computer) and choose **Remove from Keep reading**. The series stays in your library and your progress is
untouched; it only leaves that row, for you. It comes back by itself the next time you read a chapter of it. To bring it
back sooner, **Hidden (n)** beside the row's title lists what you removed; pick one to put it back. The same removal
applies to your e-reader's Keep reading shelf (OPDS) and to *Pick back up*.

**Your favorites in your order** (since v0.97.0): **Manage** at the end of the *Your favorites* row opens your favourites
as a list. Drag one into place (on a phone, hold it a moment first), move it a step with its arrows, or take it off with
its ×. Home shows them in that order, and so does every other device and the OPDS feed. A series you favourite later
comes first until you move it.

**Background** (since v0.66.0, **Profile → Settings → Appearance**): **OLED black**, the default and true black, or
**Graphite**, a soft charcoal, or **Midnight**, a deep blue, for screens where true black is harsh. The whole app follows,
the page, cards, sheets, the sidebar and a phone browser's own bar included, and nothing else about the look changes.
It is saved to your account like the accent colour; the sign-in screen stays black.

**Lists** are your own shelves — *Plan to read*, *Reading now*, anything. Make one under **Lists** with **New**, and
add series to it from a series page with the **List** key under the reading button (*Add to list*). The sheet ticks the lists that already contain the series: tick one to add it, or untick it to remove it. It stays open so you can change several lists, then press **Done**. Only your hand-picked lists appear; smart lists follow their filters and shared lists belong to their owner. A list shows its series with the Library's covers
(since v0.55.7, [#164](https://github.com/AngeloSha/uchiyomi/discussions/164)): the unread count, the **NEW** ribbon and
the favourite heart, counted from your own reading. **Sort by** orders it: **Your order** (the list as you arranged it,
the default), **A–Z**, **Z–A**, **Last read** (what you read most recently first), **Most unread** and **Latest chapter**
(the series whose newest chapter came most recently first). Each list remembers its own order, on your account, so it
opens the same way on your other devices. **Edit** removes series from the list and moves them within your order with
the arrows; a series added to a list goes to its end.

**Dragging to reorder.** Wherever the app keeps something in an order you choose, you can drag it into place as well as
use its arrows: Home's rails in **Customize Home**, the series of a list while you **Edit** it, the **Source order**,
the **Default priority** of scanlation groups in **Admin → Settings → Downloads → Scanlation groups**, and a series' own ranked groups in
its *Sources & translations* sheet. With a mouse, press an item and move it; a bar in the accent colour shows where it
would land, and letting go there puts it in place. On a touch screen, **hold** the item for a moment until it lifts,
then drag (a finger that moves at once scrolls the page, as usual). A key, field or link inside an item keeps its own
press, **Escape** cancels a drag in progress, and the arrows stay for keyboards and screen readers.

Each List card also has **Show on Home** (v0.55.8, the remaining part of
[#164](https://github.com/AngeloSha/uchiyomi/discussions/164)). Pick zero to three and arrange their Home positions
with the earlier/later arrows. Home follows that order and shows up to twelve series per rail. An empty selected List
keeps its position and appears as soon as it has a series; a deleted List is ignored and disappears from the saved
choice on the next edit. Choosing none is deliberate and shows no List rails. Until you edit this once, Home keeps the
old behaviour: the first three nonempty Lists.

**Smart and shared lists** (since v0.61.0). In the Library, set the filters and order you want and press **Save as
list** (the key at the end of the filter row; **Update "…"** when you opened the Library from that list). The list is
*live*: it shows whatever in your library matches those filters now, as the Library would, and grows and shrinks with
it. **Edit filters** on its page opens the Library with them on. Any list, smart or hand-picked, can be **shared with
the household**: everyone else then finds it under **Shared with you** on Lists, can read it and put it on their Home,
and can never change it; each of them sees only the series they may open, and a shared list that would show someone
nothing is not listed for them at all. A smart list's filters are seen only by you. An OPDS reader gets each of your
lists as a shelf, beside *Keep reading* and *Favourites*.

Since v0.61.0 Home also has **Pick back up**, the series you stopped part-way through between three months and two
years ago (Keep reading has the last three months), and **Hidden gems**, series AniList's readers score 75 or more
that nobody on this server has read yet, one card per work.

**Right-click a series** anywhere it appears — the library grid, Home's rails, Up next in the reader — or press
and hold it on a touchscreen, for a short menu (since v0.48.0): **Open in a new tab**, **Copy link**,
**Favourite**, **Mark all read** / **unread**, and for an admin **Check for new chapters**. Shift+right-click still
opens the browser's own menu, and so does a right-click on selected text or in a text field. **Profile →
Settings → Appearance → Right-click menus** turns them off on that device; the ⋯ buttons keep working either way.

**Messages** — *Marked read*, *Fetching 3 chapters…*, *Could not save* — appear as small cards at the **bottom**
of the screen (since v0.49.0; they used to be capsules at the top, where they covered a dialog's title). On a
phone they sit just above the bottom bar, or above the select bar in select mode; while a dialog is open, one at
a time takes the bottom bar's place, so the dialog is never covered; in the reader they rise above the chapter
list or the settings sheet. On a laptop they sit in the bottom-right corner (bottom-left in Arabic), narrowing
beside a dialog. A message stays as long as it takes to read — longer for longer ones, at least six seconds for
an error — and waits while you hover over it, touch it or tab to it. ✕ dismisses it, and on a touchscreen so does
swiping it down. The same message twice shows once with *×2*, and at most three show at once. A message about
something still going on (*Checking for new chapters…*) has a small turning ring where the others have a mark.

Search opens the **command palette**: one box that finds any series in the library and runs the quick actions
(Surprise me, Updates, Refresh library and so on). With a keyboard there are three ways in: **Ctrl+K** (**⌘K**
on a Mac) or **/** open it empty, and simply **starting to type** a title opens it with that first letter
already in the box, so *"one p"* typed on the library page is a search. Only letters and digits do this, and
only when nothing else wants the key: not while you are typing in a field, not with a dialog open, not with
Ctrl, Alt or ⌘ held, and never in the reader, which keeps its own keys. Under a Japanese or Chinese
interface the palette opens empty instead, so the input method composes the whole title. **Profile → Settings →
General → Type anywhere to search** switches the typing, and the **/** shortcut with it, off on that device;
**Ctrl+K** keeps working. A phone has no such keys, so the **Search** tab has a **Search pages, settings and actions**
button under its box that opens the same palette, with what you have typed already in it.

**Search finds pages and settings too** (since v0.55.4). Type two letters or more and, under the series, **Pages and
settings** lists what the words name: every page of **Admin** and of your **Profile**, every setting on them (since
v0.86.0), the profile's cards, the import, the *Cloudflare solver* and the *Version* on Health, and *Rescan everything*
on Maintenance. A name works in your language and in English, and so do a few words people type instead
(*flaresolverr*, *mihon*, *2fa*, *discord*), and an old name still finds where it went (*Scanlators*, *Updates &
schedules*, *Tasks*). Each row says where it is (*Admin → Settings → Downloads*), and choosing it opens that page and
the row itself, highlighted once it has loaded. Admin pages are listed for admins only, and what the desktop app does not have is not listed there. On a phone,
the **Search** tab lists the same ones under the series it finds.

### Your reading: time, Wrapped and Incognito

**Reading time** (since v0.61.0). **Profile → You → Reading studio** shows how long you have read in the last 7 days,
the last 30 days and this year, about how long a chapter takes you, the hours of the day you read and on which
devices. It is worked out from the page turns Uchiyomi already records, so it covers your reading from before the
update too: a pause of more than five minutes is a break, not reading, and two devices reading at once are never
counted twice. **Wrapped** adds the year's hours, and a series page says how long catching up would take (*Catch up
in ~2 h*). The household's weekly board stays a count of chapters.

**All time** (since v0.75.0). Next to *90 days*, *180 days* and *365 days*, the Reading studio's **All time** shows one
heatmap from the day you started reading to today (up to about ten years), and nothing else: the other panels are
built for a window of up to a year. Its days keep their size, so a long history scrolls sideways inside the card,
opening on the newest weeks, with the year and the month over the first week of each.

**Badges** (since v0.75.0). Each badge says what it takes and where you stand: hover it, tab to it or tap it, and the
line under the badges says, for example, *Bookworm · Read 50 chapters · you have 40*. Until you pick one, that line is
about the next badge. **Show locked** lists the badges you have not earned yet, nearest first; it is off until you turn
it on. Chapters count once each, however many times you read them.

**Avatar frames** (since v0.89.0). Each badge unlocks a frame for your avatar, cast in its badge's metal: *Bronze*
(Reader), *Silver* (Bookworm), *Ember* (On a roll, with a flame for each day of the streak), *Gold* (Centurion, with a
laurel), *Moonlight* (Devoted, a crescent and stars) and *Aurora* (Legend, a crown and a slow halo). Pick one in
**Profile → Settings → Appearance → Avatar → Frame**, or from **Badges unlock frames for your avatar** under the badges.
A frame you have not earned yet is shown greyed: tap it to see what it takes. Everyone in your household sees the frame
you wear, wherever your avatar shows -- the corner, the household board, comments, lists -- and the server checks it is
yours to wear. A frame shines now and then and Legend's turns; **Reduce effects** or your system's reduced motion keeps
them still. The frame you wear stays on until you pick another; *None* takes it off.

**Insights** (since v0.75.0, **Profile → Insights**). What your reading adds up to, beside what the Reading studio and
Wrapped already show: **At this pace**, when you would finish each series you are reading at your pace through it over
the last four weeks; **Your best** day and week; the **genre and source mix** of this month's chapters against last
month's; **Series you started**, how many you finished, are still reading or dropped (chapters left and nothing read
in two months), and around which chapter you usually stop; and your **backlog**, the unread chapters of the series you
have started, which hold the most and which have waited longest. It is worked out from the same page turns as the
Reading studio, so Incognito reads are not in it, and 18+ series are named only while **Show 18+** is on.

**Incognito reading** (since v0.61.0, **Profile → Settings → General**, or the reader's own settings). While it is
on, your place is still kept — Keep reading and every resume work as usual — but what you read leaves no trace: no
history, no stats or streaks, nothing on the household's boards or rails, and nothing sent to AniList, MyAnimeList or
Kitsu. It covers your whole account, on every device and in Mihon too, because the server applies it. A line at the
top of every page says it is on, with **Turn off**, and the reader shows *Incognito*. Turning it off does not send
what you read meanwhile; a tracker catches up at the next chapter you finish.

**Quick settings.** Your profile photo, in the top bar on a computer and at the top of Home on a phone,
opens a small panel instead of going to Profile: **Incognito reading**, **Show 18+** (only if the server has something
for it to reveal) and **Reduce effects**, the same switches as **Profile → Settings** and the same state, so flipping
one there moves the other here. **Profile** and **Profile settings** in the panel go to the page; **Sign out** is there
too, except in the desktop app. **Esc**, a tap outside or tabbing away closes it.

**Your profile** opens under its hero — your name, how your reading is going, the weekly goal (tap its ring to set
it), your chapters and series, and what to read next — and then one list (since v0.88.0): **You** and **Insights** as
two pictures (your latest covers, your last four weeks), then **Settings**: **General** (the language, how series pages
list chapters, shortcuts and Incognito reading), **Appearance** (the background, the accent colour, your avatar and
Reduce effects), **Reading** (the reader's defaults, below), **This device** (offline downloads, new-chapter alerts and
installing the app; not in the desktop app), **Connections** (trackers, reading apps and API tokens) and **Account**
(password, two-factor and sessions; not in the desktop app). **Admin**, **Support Uchiyomi** and **Sign out** are at its
foot. The box above the list finds any page or setting by name and opens it. On a computer the list stays beside the
page, under the hero — in full above You, a slimmer band above the rest; on a phone the hero and the list are the first
screen: tap a row to open its page, under a band of the same art, and Back returns to the list. A row marked *This
device* is kept by this browser only; every other setting follows your account.

### Upload a series

For a series no source carries, when you already have its chapters as files: **Upload a series** in the Library's
header (the arrow-up key on a phone) opens a page of its own. Give it a title, choose the files (.cbz, .cbr, .zip, .rar,
.pdf or .epub, as many as you like), and **Upload**. The files go into the download folder under `Uploads/<title>`, one
after another in name order, and the library scan makes them a series. The chapter number is read from each file name,
as for every file the scan meets (see *How a chapter's number is read* below), so name them like `Chapter 12.cbz`.

- A title already in the library is refused before anything is written: pick another.
- New manually uploaded series start unmonitored. Turn on **Auto-update new chapters** in **Edit details → New chapters**
  to enable monitoring and normal source health checks. Uploading into an existing series preserves its monitoring setting.
  On upgrade, existing uploads without a main or followed source are unmonitored once; later changes to monitoring are kept.
- Nothing is overwritten, and a file whose contents are not the archive its name says is refused. One refused file
  does not stop the rest.
- ZIP/CBZ/EPUB files can be up to `UPLOAD_MAX_MB` (2 GB by default); PDF and RAR/CBR files are capped at 128 MiB because those readers load the whole file. The archive index and its first page must be readable. Uploads also stop at the download disk's `MIN_FREE_GB` floor, including uploads without a declared size.
- Admins can always upload. A member needs **Can upload series**, which an admin turns on per member under
  **Admin → Members**. It is off by default.

To fill missing chapters of an existing series, open its **More → Upload chapters** action. The same permission is
required, and members can upload only into a series they may open. The files land in that series' download folder;
existing files and the read-only library are preserved. A stored file whose scan is pending is reported separately:
run a library scan before retrying it. Two uploads can run at once; a series being changed by another task waits.

### Upload loose images as one chapter

In **Upload a series** or **Upload chapters**, choose the image option, select images or a folder, and check the
page order before uploading. Give the chapter a name such as `Chapter 12`; the server validates each image and
stores one CBZ, then indexes it like any other chapter. File names inside the CBZ follow the reviewed page order.
Folder names do not become server paths. A corrupt page is refused with its name so you can replace it and retry.

A chapter may contain up to 2,000 pages, each at most 64 MiB and 64 million decoded pixels; the complete upload
must also fit `UPLOAD_MAX_MB` and the existing disk-space floor. Validation and staging run sequentially, and an
interrupted upload does not replace an existing chapter. A stored chapter still waiting for indexing is reported
separately so you can scan before retrying.

### Local cover and banner files

Put `cover.webp`, `cover.png`, `cover.jpg`, `cover.jpeg` or `cover.avif` beside the series' chapter files, or inside its
`artwork/` folder. The same names with `banner` supply its banner. A library scan validates and caches the images;
changes and removals appear on the next scan. Read-only library folders work. An explicit artwork upload, image link
or first-page choice takes precedence; these files take precedence over automatically found artwork. Original files
are never changed.

### What counts as a chapter

Point `LIBRARY_PATH` at what you already have. A chapter can be any of:

| | |
|---|---|
| `.cbz` / `.zip` | the usual comic archive |
| `.cbr` / `.rar` | read with a pure-wasm unrar, no extra install |
| `.pdf` | pages are rendered at reading resolution, so a PDF behaves exactly like a CBZ |
| `.epub` | **image** EPUBs only, which is what manga bought from a store ships as |
| a folder of images | loose `.png` / `.jpg` / `.webp` / `.avif`, sorted naturally |

Two things worth knowing. **EPUB pages come out in spine order**, not filename order, because store-bought
manga routinely names its image files by an internal id that sorts wrong. And **a text ebook is not a
chapter**: a reflowable novel has no images in its spine, so it yields no pages and the scanner skips it
rather than adding something that opens to nothing. Uchiyomi is a manga reader, not an ebook library.

Any folder depth works, and `ComicInfo.xml` is read when an archive carries one.

### What counts as a series

A folder is a series when it directly contains chapters, at any depth. A folder that holds no chapters of its own
(a publisher, a source, an author) is only a grouping folder, and the series inside it are found one by one.

A series folder can hold series of its own too. Since #510, a folder with chapter files of its own *and* subfolders
with chapters gives you both: in

```
comics/
├── Uncommon Stories.pdf
└── Marvel/
    ├── Dark Reign The List X-Men (2009).cbz
    └── The Amazing Spider-Man/
        ├── Amazing Spider-Man 001.cbz
        └── Annuals/Annual 01.cbz
```

`comics` is a series of one chapter, and so are `Marvel` and `Annuals`, and `The Amazing Spider-Man` is a series of
its own. Before, the scan stopped at `comics`, so one loose file at the top of a library hid everything below it. The
loose files still form their folder's series exactly as before, and every series that was already in your library keeps
its chapters and its place.

Some subfolders of a series are part of that series, never series of their own:

- a **folder of images** is one of its chapters (`Berserk/Volume 01/001.jpg`), and is never looked into;
- its **`artwork/`** folder (cover and banner);
- hidden folders and NAS junk (`.something`, `@eaDir`, `#recycle`, …);
- a folder that holds **pages and an image subfolder but no chapter file** of its own (`Chapter 3/` with its pages
  and an `extras/` folder): that is a chapter with extras, not a series, so it is left as part of the series it is in.
  Its pages are not read as a chapter (put the extras somewhere else to make it one); anything deeper inside it is
  still looked at.

A folder of archives inside a series (`Berserk/Extras/Omake.cbz`) is a series of its own, named after the folder.
To see what the scan decided folder by folder, set `LOG_LEVEL=debug`: it logs a `[scan]` line for each subfolder it
read as part of a series and each series it found inside another.

### How a chapter's number is read

Since v0.55.2 a file the scanner meets for the first time is numbered by these rules, in order:

1. **A chapter word and its number win**: `Ch`, `Ch.`, `Chap`, `Chapt`, `Chapter`, `Cap`, `Cap.`, `Capitolo`,
   `Capítulo`, `Chapitre` or `Kapitel`, in any case, with or without a dot or a space. `Vol 3 Chapter 12.cbz` is
   chapter 12. Kavita's short form counts too, `v03 c012`, when the `c012` stands on its own; the `(c2c)` tag on
   Western scans is not chapter 2.
2. **Else `#` and its number**: `Batman #12 (1987).cbz` is 12.
3. **Else the first number that is neither a year nor a volume's.** A year is four digits from 1900 to 2099 inside
   `( )` or `[ ]`, so `Watchmen (1986) 01.cbz` is 1. A volume's number, right after `Vol`, `Volume`, `Tome`, `Band` or
   a lone `v`, is passed over when another number follows it; `Tome 01.cbr` on its own is still 1.
4. **A range**: a dash and a larger number right behind the chapter's, with no space around the dash, make one file
   that holds several chapters. `Batman 01-07 (1987).cbz` holds chapters 1 to 7 and reads *Ch. 1–7*; `Ch. 1–7` works
   the same way. Never when the second number is a year (`Batman 12-1987`) or the two are part of a date.
5. **A name with nothing else**, `Watchmen (1986).cbz` or `Oneshot.cbz`, gets no number (0) and sorts by its name.

The files Uchiyomi downloads itself are named `Chapter 12.cbz` and read exactly as before.

**Leading zeros in chapter file names** (**Admin → Settings → Downloads → More options**, since v0.116.0, off by
default) names them `Chapter 0012.cbz` instead, for e-readers and other apps that sort by the letters of a name and
would put chapter 10 before chapter 2. Turning it on renames the chapters already downloaded, in the background; a
series that is downloading waits its turn. Turning it off gives them their plain names back. Reading progress stays
where it is, Uchiyomi itself goes on showing *Chapter 12*, and files in your own library folder are never renamed.

**Chapters already in your library keep their numbers.** A chapter scanned before v0.55.2 goes on being read the
old way, by the first number in its name, so nothing is renumbered behind your back and what your trackers were told
stays true. A renamed file is a new file to the scanner and is read by the rules above. **Edit a chapter** (section
4) fixes any number by hand, old or new, and since v0.55.4 **Admin → Settings → Maintenance → Rescan everything** reads a whole series
again by these rules when you tick it (*Numbering hand-named files again*, section 8).

A file holding a range is one chapter row, and one file in the series' chapter count. Everything about *which*
chapters you have counts every number in it: no gap is reported between 1 and 7, the updater does not fetch 2 to 7,
and the sources' 2 to 7 are not listed as missing. Finishing it tells AniList and the other trackers 7, and *Mark
caught up* and *Mark previous as read* go by its end. In Mihon it sorts as 1 and is named `1–7`. A renumber by posting
order leaves it alone; Edit a chapter gives it one number instead.

---

## 4. A series & its chapters

![Series](shots/series.webp)

The series page shows the cover, an ambient backdrop, one muted line about where the chapters come from,
genres, description, and the **chapter list**.

**Find more by an author** (since v0.100.0, [#338](https://github.com/AngeloSha/uchiyomi/issues/338)). Each name in
the *by …* line under the title is a link: it opens the Library showing every series by that person, with an
*Author:* tag above the grid you can clear. A series with several authors shows each name on its own. A name finds every
way it is written: *Chugong (추공)* also finds a series that only says *추공*, and *Gi So-Ryeong* finds *Gi So Ryeong*.
It matches whole names, so *Oh* is not every name with "oh" in it. **Save as list** keeps the author, so a list of
someone's work fills itself as you add more of it. Genres link the same way, to the Library filtered by that genre.

**Find more by this author** on that filtered library opens Discover with the author's name. Discover's
**Search by** control offers **Title**, **Author**, and **Artist**. Creator searches use the provider's own
creator fields and only ask sources that support them; they never substitute a title search. MangaDex
supports both roles, including enabled languages and further result pages. An extension participates only
when it declares an Author or Artist text filter; a source with only one role is only asked for that role.
A provider's combined Author / Artist field searches either kind, as that provider defines it. Filter names,
positions and group nesting come from the extension; no title syntax or saved preference is changed.
Extensions without creator search support are left out. The chosen field stays in the address when you reload.

- **The reading button** says what it opens (since v0.60.0): *Continue · Ch. 12* when a chapter is half read (the
  one you read last), *Next · Ch. 11* when you finished chapters 1–10 and nothing is half read, *Start reading* the
  first time, and *Read again* once everything is read. A series with no chapter on disk yet shows *Nothing to read yet*
  instead (see *Chapters the sources have that you don't*). The line under it names the page you stopped on, and a bar
  says how many chapters you have read (*9 of 24 read*). On a phone, once you scroll past it, a small bar with the same
  button, the heart and **More** stays above the bottom navigation.
- **Ratings** sit in one panel: **AniList**'s score out of 100 and how many readers list the series there (tap it to
  open the series on AniList), beside **Your rating**. Tap a star to rate; tap your current star again to clear it.
- **Chapter names.** A row reads *Ch. 12 · The Sound of Thunder* when the source names its chapters. The
  name is taken when a chapter is downloaded, and chapters downloaded before this was kept pick theirs up
  on the series' next source check (nightly, or **Check now**). Many sources only ever say *Chapter 12*;
  those rows show the number alone, since repeating it adds nothing — unless you switch on **borrowing**
  (below), which takes the names from another source.
- Four keys sit under the cover (since v0.60.0): **Favourite** (heart; adds it to your favourites and smart offline
  sync), **Offline** (*Save all offline*: copies every chapter to this device for reading with no connection;
  to pick which ones, use **More → Choose chapters to save offline**), **List**
  (*Add to list*) and **More**. **More** holds the rest, grouped: *Reading* (notes and saved pages, mark all read
  or unread), *Chapters* (Choose chapters to save offline, Find missing chapters, Archive slowly, and for an admin Check for new chapters and, while any
  is hidden, Show hidden chapters), *Share* (copy
  the link, open in a new tab), and for an admin *Edit details*, *Change cover*, *Move library*, *New banner*,
  *Rename folder* and *Remove from library*. *Move library* files the series under another library (or *Automatic —
  follow the folder*, which hands it back to the folder rule); no files move, and the choice survives the next scan.
  An admin's right-click or ⋯ menu on a series card has it too. On a computer it opens as a menu, on a phone as a sheet.

  ![The series page's More menu, open: Reading, Chapters, Share and Admin groups](shots/series-more.webp)
- Click any chapter to read it; the ⬇ on a chapter saves just that one to this device. Toggle
  **Oldest/Newest** to flip the order; since v0.105.0 the order you pick is kept for every series, on every device
  you sign in on ([#408](https://github.com/AngeloSha/uchiyomi/issues/408)).
- **Mark all read** does what it says to every chapter of the series; **Filter** narrows the list to one
  translation group or hides the grey rows; **Select** picks chapters one by one for the actions described
  in *Selecting chapters* below.
- A long series shows its chapters **100 at a time**, with a pager above and below the list (first,
  previous, a picker named by the rows each page holds — *901–1000* — next, last). The list opens on the
  page holding the chapter *Continue* would open, so a reader on chapter 956 lands among the 900s. Picking a
  page keeps you there; a new series, sort order or filter goes back to following *Continue*. Every chapter
  is listed — before this, the list and the reader's chapter list stopped at chapter 1000.
- **Show all chapters at once** (**Profile → Settings → General**, off by default, saved to your account so
  every device you sign in on follows it): the whole list on one page, with no pager. Every grey row is shown
  too — no *Show all {n}* row — and the runs of older chapters start unfolded; *Hide* on one still folds it for
  as long as you are on the page.
- **Right-click a chapter** (or press and hold it on a touchscreen, or Shift+F10 on the keyboard) for the same
  menu its ⋯ button opens: mark it read or unread, mark everything before it read, its versions, and for an
  admin its number and title (since v0.48.0).
- **Compact chapter list** (since v0.47.0, **Profile → Settings → General**, off by default, this device
  only, and shown only on a device with a mouse or trackpad): on a computer, rows without the thumbnail and the status dot, with a row's buttons appearing when
  you point at it — more chapters on one screen. The title's colour still says read or unread; the
  thumbnail's progress bar is what the row gives up. Phones and tablets keep the full row.
- The line under the title — *MangaDex · Example Scans +2 · 4 not here yet ›* — is the series' source, who
  translates it and how many chapters the sources have that this server does not. Tap it for **Sources &
  translations**, described below.

Two words the page uses on purpose: **Fetch** (☁) brings a chapter onto the server, for everyone; **Save
offline** (⬇) copies one to this device. The (i) in *Sources & translations* explains them, and what a
source, an extension and a translation group are, in five lines.

Progress, favorites, and history are **per-user**, so each account has its own.

**Filtering the library.** The Library's filter panel (a sidebar on a computer, **Filters** on a phone): read state
(not started / reading / finished), publication status, genres, and the source a series comes from
(**Main source** / **Any source**). Picking several genres means all of them. Active filters show as
removable tags above the grid, and they live in the URL, so you can share a filtered view. An author (a name on a
series page, since v0.100.0) shows there as a tag too.

**Doing something to many series at once.** Hit **Select** on the Library page, tap the ones you want, and the
bar at the bottom shows what can be done with them. With a keyboard, **Shift**-click picks every series between the
last one you clicked and this one (since v0.96.0, [#333](https://github.com/AngeloSha/uchiyomi/issues/333)); on a
picked one it unpicks the run instead. **Select all**, beside *Done*, takes every series loaded
so far — the grid loads as you scroll, so scroll further and tap it again for more; the count on the bar
says how many are in hand. The chips:

- **Mark read** / **Mark unread** and **Favourite** — for everyone. Marking a backlog read deliberately does
  not count towards streaks or the household leaderboard, since you did not read it this week.
- **Remove from favourites** and **Add to list** (since v0.115.0, under **More**) — for everyone. *Add to list* offers the
  lists you made by hand, or a new one; series already in the list stay as they are.
- **Fetch newest** — for anyone who may download (the same permission as the series page's *Fetch*). For each
  selected series it grabs the newest chapter its sources list, if that one is not on the shelf yet: one
  chapter per series, whatever the series' *latest N* floor says, and without moving that floor — nothing
  below the floor is ever fetched, and a series that already holds its newest listed chapter answers *up to
  date*. It runs on the server: the bar counts it up (*Fetching 3 of 12…*), you can leave the page, and when
  it finishes a toast sums it up — *Fetched 3 chapters · 8 up to date · 1 skipped · 1 failed*, only the
  non-zero parts, or *Nothing to fetch*. A series is *skipped* when its source is disabled or in a cooldown,
  when the chapter is being held for your preferred group (pick a copy on the series page to take it now),
  when a download is already running for it, when its chapters are waiting to be renumbered (see *Chapter
  numbering* in section 4), when it is not in your library, or when the chapter was
  deleted from this server on purpose — by the read-chapter cleanup, *Delete from server* or *Delete
  files* — in which case *Fetch again* on the series page brings it back; it *fails* when the source did
  not answer or the chapter could not be saved — the Health page has the details. A source the admin
  disabled is never asked. One run at a time for the whole server; while the run is inside a series, that
  one series' own *Fetch* answers *busy*, and no other. If the page stops hearing from the server — three
  status checks in a row unanswered — the toast says *Lost track of the fetch. Check the library in a
  moment.* rather than summing up: the run itself carries on. A *Nothing yet* series and one
  imported from a Mihon backup or a tracker list are exactly what this is for: the nightly check follows
  them without fetching, and *Fetch newest* is how their latest chapter lands.
- **Archive slowly** (since v0.49.0) — for anyone who may download; a key on a laptop, and under **More** on a
  phone. It queues every selected series for the slow archive, which fetches what each is missing a chapter at a
  time over nights or days (section 4, *Fetching a whole series slowly*), and one message sums it up — *12 series
  queued for the slow archive · 3 series had nothing older to fetch*.
- **Move to library** and **Remove from library** — admins only, behind **More** at every width (since v0.49.1;
  before, they were keys on a laptop).
  *Remove from library* asks *Remove {n} series from the library?* and says what it does not do: **no files
  are deleted**, the chapters stay exactly where they are on disk, and everyone's reading progress, history,
  favourites and ratings are kept, so any of them can be put back at any time from **Admin → Library**. It
  is the series page's **More → Remove from library** over a selection, nothing more; a series that was merged into another, or is
  already hidden, is skipped and counted (*Removed 11 series · 1 skipped*). A selection that hid nothing
  says *Nothing removed · 1 skipped* and keeps the selection so it can be corrected. Deleting files stays a
  separate, per-title step on **Admin → Libraries** — see section 8.
- **Find other sources** (since v0.49.1) — admins only, behind **More**. It searches the other sources for every
  selected series and follows the ones whose title and chapter numbers match (section 4, *Find other sources*); the
  message says where to watch it, *Library → Downloads*.
- **Monitor** and **Unmonitor** — admins only, behind **More**. They switch each selected series' *Auto-update
  new chapters* (**Edit details → New chapters**) on or off. An unmonitored series gets no new chapter searched
  for or downloaded by anything that runs by itself: the hourly check, its pass over chapters saved with pages
  missing, the nightly repair, *Fix everything* and the slow archive (whose queue entry waits where it is until
  the series is monitored again). *Check now*, *Fetch*, *Fetch again* and *Fill now* on the series still work.
- **Delete chapters** — admins only, behind **More**. It deletes the chapters Uchiyomi downloaded for every
  selected series, as the series page's *Remove chapters* would, except each series' cover chapter, so the
  tiles keep their covers. Files in a library you built by hand and bookmarked chapters are left alone, the
  chapters stay listed with everyone's reading history, and *Fetch again* brings one back. **Also stop updates
  for these series**, ticked by default, unmonitors them too — otherwise the next check downloads their newest
  chapters again. **Deleting a chapter somebody is reading can lose their position in that file**, which the
  confirmation says before it starts. The cleanup is a saved server job: its window shows series and chapter
  progress, may be closed, and rejoins after a reload or proxy timeout instead of starting an unknown second delete.
  **Stop after this series** requests cancellation between series, never while a file is being removed. A series that
  is hidden, merged or busy when its turn arrives is skipped and named; a server restart marks the unfinished run
  interrupted. This is not *Delete files*, which takes a series' whole folder and stays a per-title step on
  **Admin → Libraries**.
- **Cancel** leaves select mode. It stays live during a *Fetch newest* run: tapping it stops watching the
  run and leaves select mode, and the fetch itself finishes on the server.

**If you are an admin**, the series page also carries the controls for that series:

- **Edit** its title, author, publication status, genres, summary, cover and banner art. All of it applies
  everywhere (search, sorting, the library's genre filter, the recommendation rails, the reader header)
  and none of it touches
  your files. Anything you set here survives the next scan; anything you leave blank keeps following what
  the files say.
  The **Genres** field is a tag box: type a genre and press Enter, a comma, or leave the field to add it,
  Backspace on an empty field removes the last one. While you type, the genres your library already uses are
  offered (arrow keys and Enter, or tap). Suggestions and additions ignore capitalization and surrounding spaces
  when comparing genres. Typing a known genre uses the library's spelling.
- **Edit a chapter** from its row menu, if its number came out wrong. Numbers are read from the filename (see *How
  a chapter's number is read* in section 3), and a chapter scanned before v0.55.2 by the first number in it, so
  its `Vol 2 Ch 5.cbz` is chapter 2. Correcting it fixes the reading order and what gets reported to a connected
  tracker; on a file holding a range of chapters it gives the file that one number.
- **Auto-update new chapters** (in *Edit details*, on its *New chapters* tab) says whether the updater keeps checking
  this one for new chapters, and **More → Check for new chapters** runs that check immediately instead of waiting for
  the next sweep (it is also in *Sources & translations*, as *Check now* under the *Sources* list).
- **Sources & translations**, the sheet the line under the title opens, is where the groups that release
  this series are ranked or blocked, for when its source lists a chapter from more than one; *Edit details*
  only points there now. See *Sources & translations* below.
- **Sources**, at the top of that sheet, lists where the chapters come from: the source the series was added
  from, and any other you have told it to follow. See *Following a second source* below.
- **Remove from library** (the last item in **More**) hides the series rather than erasing it. Chapters, ratings, favourites and everyone's reading
  history stay attached, so nothing is lost and it can be put back (see section 8). A hidden series stays
  hidden when the library is rescanned instead of reappearing as a new one, and adding the same title again
  from a source puts the same series back, history and all. What each kind of delete does and does not
  erase is spelled out in section 12, *Where your data lives and how to delete for good*.

### When the next chapter is likely

Since v0.61.0 Uchiyomi estimates **when a series' next chapter is likely to come** — the *release radar*. It goes by
when the series' chapters usually come: the dates its sources list, or, where they list none (most don't), when the
chapters arrived on this server. It gives an estimate only for a series that keeps a rhythm — four releases or more,
mostly evenly spaced, still running and followed for new chapters — and always says it as one: *Next chapter ~Friday ·
usually Fridays*, *due any day*, *running late*. A series that ships in bursts, or has ended or paused, gets none.

- On the **series page**, the line under your reading progress: *Next chapter ~Friday · usually Fridays*, and *Catch
  up in ~45 min* when you are behind.
- **Updates → Expected this week**: your favourites and the series you read in the last 90 days whose next chapter is
  due within a week, soonest first, the late ones on top.
- The Library's **Releasing soon** order, each card saying *~Fri*, *Due* or *Running late*.
- The reader's last page: *You're all caught up* with what is coming, when a series has more on the way.

A series that goes quiet for three of its usual intervals (two weeks at least) stops being *late* and drops off these
lists until it releases again. The estimates are refreshed after every check for new chapters and, after an update,
for every series a minute after the server starts.

### Related works

Since v0.61.0 a series linked to AniList has a **Related** row on its page: its sequels, prequels, main story, side
stories, spin-offs and alternative versions, from AniList. One you already have opens in your library; one you don't
opens Discover searching your sources for it (or, for an account that may not add series, says it is not in the
library). The reader's last page has **Next in the story**, and **More like this** puts first what AniList's readers
recommend that you already have. These are kept up in the background with the AniList scores, about every six hours;
nothing asks AniList when a page opens, a library with AniList lookups off sends nothing, and the 18+ switch and age
limits apply as everywhere else.

### Titles on AniList

A series linked to AniList shows, above its summary, the **English**, **romanised** and **Japanese** titles of that
entry, each one that has a name and differs from the title the page already shows. The server asks AniList for them
when the page is opened, keeps the answer, and asks again after a month (after a day when AniList had no names). A
series with no AniList link, or in a library with AniList lookups off, sends nothing and shows nothing; if AniList is
busy or unreachable the page shows the names it last kept. These are read-only and are separate from the **Other
names** an admin keeps for searching.

Admins can correct a match in **Edit details → Details**. Enter an AniList manga URL or ID and choose **Link**
or **Change link**. **Unlink** removes the match and turns off automatic matching for that series. The
**Allow automatic AniList matching** checkbox controls whether Uchiyomi can match the series by title.

### Cover and banner

When nobody chose a picture, a series is shown with:

- **its cover**: the cover of the source it was added from; else AniList's, when AniList's entry carries the series'
  name; else its own first page. When the read-chapter cleanup (section 8) deletes the chapter that page is in, it keeps
  a copy of the page first, so the cover stays.
- **its banner**: AniList's (or its anime adaptation's) on the same condition; else one made from the series' own
  pages (*New banner* in *Edit details* picks another).

Since v0.55.7 ([#168](https://github.com/AngeloSha/uchiyomi/discussions/168)) an online match counts only when one of the
entry's names — its romaji, English or native title, or a synonym — is exactly one of the series' names: its title, the
title you set in *Edit details*, its *Other names* (below), with case, accents, punctuation and bracketed asides set
aside, and a leading *The*, *A* or *An* ignored when at least six letters remain. A name that merely contains the
series' name is another work: *Morgan Lost: Dark Novels* is not *Morgan Lost*.
Since v0.103.1 a synonym is the last resort: synonyms are anyone's to add on AniList, and an anthology lists every story
in it (*Pick Me Up* had been linked to an 18+ anthology with a story of that name). When an entry matches only by a
synonym, AniList's next few answers are looked at, and the entry that has the name as its own title wins.
The same rule picks the AniList entry a series is linked to for tracker sync (section 10), and the art backfill under
**Admin → Art** follows it too. What was matched before v0.55.7 is checked again in the background
(**Admin → Settings → Maintenance → Check online matches**, section 8): a link to another work is removed, and a cover or banner that
came from another work is cleared, so the series shows its source's cover or its own first page. After the upgrade to
v0.103.1 every automatic link is checked once more, and one that matched only by a synonym moves to the entry named so
by its own title, with the cover, banner and reading direction its old entry gave the series. A link you made is never
moved.

In **Edit details** (the art column, or the *Art* tab on a phone) the cover has **Upload**, **From a link** and **⋯**:

- **Use the first page** makes the series' own first page its cover for good: nothing found online replaces it, and
  unless you set a banner yourself, its banner is made from its pages too. **Admin → Art** offers it as well.
- **Reset to automatic** goes back to the automatic cover described above.

The line under the cover says which it is.

**Choosing a cover from a source** (admin). **More → Change cover** on the series page, or on a computer a click on the
cover (it says *Change cover* on hover). The sheet shows the current cover and the cover each source the series uses has
for it, each labelled with the source's name; a source that is switched off, cooling down or failing is not asked. Pick one and **Use this cover**: the server fetches the picture itself and keeps
its own copy, so the cover survives the source changing or going away. **Upload your own…** on the same sheet takes
a picture from the device instead. The new cover shows at once on every card of this device, not after the browser's
day-long copy of the old one runs out.

### Hero title artwork

On a computer, the home carousel and a manga's series-page hero can show its own transparent title logo. Without a
logo, the title uses a readable style matched to its genres and cover colours. On a phone (and any screen under 1024
pixels wide) the cover itself is the hero and already carries its lettering, so the hero shows that readable title
instead of the logo, and the logo is not downloaded (since v0.102.2). A logo in the original language, or one whose
language is not known, keeps the readable manga title underneath it.

**Admin → Art → Automatic title logos** enables background logo lookup (until v0.105.0 it sat under Settings → Series &
chapters; both title artwork switches now sit on the Art page, above the covers and banners). It is off until enabled.
Only a series with a checked or manually confirmed AniList manga link is looked up. The server first asks the
[Uchiyomi logo library](https://github.com/AngeloSha/uchiyomi-title-logos) by that ID: logos picked and cut out by hand
from official covers, one per manga, each used only when its file matches the SHA-256 the library lists (since
v0.103.0). Without a library logo, it finds matching artwork on Wikidata and Wikimedia Commons. Either way it keeps its
own copy. A title alone is not enough to choose a logo. The library's automatic online-lookup opt-out is respected, as is **Use the first page** for automatic artwork.
Opening a hero never waits for the lookup: it shows the styled title while work runs, and keeps that title when
there is no reliable logo. A provider outage leaves any cached picture available.

When automatic title logos are enabled, the server also checks the eligible library in the background; opening
each manga is not required. It resumes after restarts and retries temporary failures after the artwork provider's
requested pause. The progress panel beside the setting separates checked titles, ready logos, completed searches
with no match, retries, titles not checked yet, and missing manga links. **Scan library** checks work that is due;
**Retry no matches** also repeats eligible completed searches that found nothing. Neither action overrides a
library's online-lookup preference or an admin's artwork choice. A manga that gains a logo in the library gets it on the
next background check, even after an earlier search found nothing or found a Wikimedia logo, and a logo reworked in the
library replaces the old copy; an admin's own logo or choice of text is never replaced. A missing manga link needs confirmation through
the existing manga-link controls before automatic logo matching can use it.

The lookup accepts matching transparent Commons PNG originals as well as rendered thumbnails. If an exact manga
entry has no logo field, bounded artwork discovery can use a canonical Wikipedia page to verify the candidate
against that same manga identity. Filename similarity alone never selects the artwork.

In **Edit details → Art → Title logo**, an admin can:

- Upload a transparent PNG or WebP, or use **From a link**, to choose a logo explicitly.
- Use **Find again** to request a fresh match for a series in automatic mode. This explicit action can look online
  even when automatic lookup is off for the server or library.
- Choose **Use styled title** and a style, including a plain title. That choice stops automatic logo lookup for the
  series until it is reset.
- Choose **Reset to automatic** to clear a manual choice. A custom logo remains in charge until it is reset; a
  background result cannot overwrite a later manual edit.

The preview includes the artwork's source and attribution when supplied. Uploaded and downloaded logos are kept with
the server's configuration and included in configuration backups. Changing a title logo leaves the manga's cover,
chapter files and reading progress in place.

With the optional local extraction service installed, **Extract from cover** prepares a transparent title preview.
Choose the title area, exclude credits, and use Restore or Erase to correct its edges before applying it.

**Automatically extract cover titles** is a separate, default-off nightly option for existing and new manga.
For a checked manga link with online lookups enabled, it waits for the online logo search first; only a completed
no-match result allows cover extraction. Provider errors stay queued until retry is allowed. Series without a checked
link, or with online lookups disabled, can still receive local previews without an online search.

**Apply cover titles that pass checks** is also off by default. It requires complete-title and image checks; uncertain
results stay for review. The panel shows whether automatic applying is on, online-search progress, and why previews
need review. A preview may have several reasons. Manual artwork and corrected drafts remain protected.
See [Nightly cover titles](cover-title-batch.md) for scheduling, retry and retention details. The standalone
[cover-lettering trial](../scripts/title-art/README.md) remains available for operators testing local covers.

### Sources & translations

Under the title, every series carries one muted line that says where its chapters come from. On a phone it
reads *MangaDex · Example Scans +2 · 4 not here yet ›*: the main source with its favicon, then three small
group avatars and the busiest group's name, then how many chapters the sources list that this server does
not hold (chapters below a *Latest N* floor are not in that count; they have their own line in the chapter
list). On a wider screen the same line has room for *Translated by Example Scans, Sample Translations (+1)*
and *checked 2h ago*. When a phone is too narrow for all of it — a source with a long name such as *Example
Manga Collection (Mirror)*, say — the source's name is shortened first and the group's name second; the count and the › never give, and
when even the busiest group's name will not fit, the avatars and *+n* stand on their own. The line follows
the series' state rather than going blank: *not checked yet* on a series no sweep has looked at (a series
added as *Nothing yet* has had its first check at the add, so it never reads this), *auto-update off* in
place of the count when the updater is not watching this one,
*Source not installed* when the source it was added from is no longer on the server, *Added from disk · no
source* (admins) on a series that was scanned in rather than added, and *{n} chapters listed · none fetched
yet* on a series with no chapter on disk. A series with no source whose files name no group shows members
no line at all. Sources that name no groups — the built-in engines and sites added by URL — have no group
part.

Tap the line and the **Sources & translations** sheet opens. It has two sections, and members see both:

- **Sources** — one row per source the series is checked against: favicon, name, *main* for the source it
  was added from, *also checked* for one an admin followed, or *followed for you* for one the add dialog
  followed on its own (see *Following a second source*), *{n} chapters listed* as of the last check, and
  *checked {ago}*. A source that is no longer installed is dimmed and says *not installed*. A series with
  no source says *No source — the chapters were scanned from disk.* Admins also get an × on a followed source
  to stop following it (see *Removing a source* below), and two chips under the list: **Check now**, one for the series since a check
  visits every followed source, and **Add one from Find missing chapters**, which closes the sheet and
  opens that dialog (see *Following a second source*).
- **Translated by** — one row per scanlation group, ranked groups first, then the busiest, blocked groups
  last: a small avatar with the group's initials on a colour of its own, the name, how many chapters it has
  released and the range they cover (*{n} releases · Ch. {a}–{b}*), how many of them are here (*{n} on
  server*), and a strip of twelve squares, one per week, filled where the group released, with a dot beside
  it — green for a group still going, amber for one that has gone quiet, grey for the same silence on a
  series that is completed or ended, and grey for a group with no dated release. A group with nothing in the
  last twelve weeks gets a sentence instead of an empty strip: *quiet — no release in {n} days* when the
  cadence rule below calls it quiet — amber on a running title, grey on a finished one — and otherwise
  *last release {ago}*. Twelve weeks is past the quiet threshold of a daily or weekly group, so the quiet
  sentence is the common one; *last release {ago}* is what a monthly or irregular group reads until three
  of its own intervals have passed. **Show chapters** lists the group's
  numbers as chips — solid for chapters on this server, dimmed for ones it has not got; tapping one closes
  the sheet and scrolls the chapter list to that row. A series whose sources name no group says *No
  translation groups known yet.*; one read by a built-in engine or a site added by URL says *This site does
  not name translation groups.*

The cadence behind the dot is the one v0.33.0 introduced, and the sentence it used to show — *ships weekly ·
last release 5d ago* — is the strip's hover title and its name for a screen reader. *ships daily*, *ships
weekly* and *ships monthly* are read from the median gap between the group's last ten releases — uploads
less than half a day apart are one release, so a batch counts once — a day and a half or less is daily, up
to nine days weekly, up to forty monthly, and a longer gap is *releases irregularly*. *quiet — no release in
{n} days* is a group that has been silent for three of its own intervals or two weeks, whichever is longer,
or for forty-five days when it has no measurable interval; a group with fewer than two dated releases gets
no rhythm label, only *last release {ago}*. The dates are the ones the source shows, so a source that shows
none leaves every group without one.

Admins get the controls on the group rows — **Prefer** (the row then reads *#1*, *#2*…), the ▲▼ ranking
arrows and **Block** — and each one is saved the moment it is tapped, with a *Saved* toast; there is no draft
to lose by closing the sheet. The one thing typed, **Patience**, sits in the sheet's footer as one compact
row: the number of days, the value the series currently uses, its own **Save**, and **Use server defaults**.
What the number means — blank uses the server default, 0 takes the best copy available at once — is the
input's hover tooltip and part of the (i) explainer, so the footer stays short enough to leave the
*Translated by* rows in view on a small phone. That is where the rules in *Choosing a scanlation group* are
set. The (i) in the sheet's header opens a five-line explainer of *source*, *extension*, *site by URL*,
*Translated by* and *Fetch vs Save offline*.

Everything in the sheet is as old as the last check — the nightly sweep, or *Check now* — and the *Sources*
rows say so (*checked {ago}*), like the grey rows in the chapter list. On a series never checked, the sheet
knows only what the files on disk say — a group stamped on a downloaded chapter appears with what is on
this server and no releases; a series whose files name no group shows members nothing under *Translated
by*, and admins the empty section so patience stays settable.

### Choosing a scanlation group

A *scanlation group* is the team that translated and typeset a release. On MangaDex, and on extension
sources that carry the same information, one chapter number often exists several times: group A's release,
group B's a day later, sometimes a link to the publisher's own site. Uchiyomi keeps one file per chapter, so
something has to choose, and until v0.31.0 that was whichever copy the source happened to list first.

Now it is yours to decide. **Sources & translations** on the series page lists every group known for the
series, with the numbers above, and lets you **Prefer** groups in order or **Block** them from the group's
own row, each tap saved at once. A preferred group's
copy is taken first whenever it exists; a blocked group's copy is never taken while another copy exists. A
joint release belongs to every group listed on it: it counts as the preferred group's when any of them is
preferred, and it is blocked only when *all* of them are. A chapter that only blocked groups have released
— one group, or several that are all blocked — is **not shown** and never downloaded: it leaves the chapter
list, the *{n} not here yet* count and the list Mihon and your trackers read the moment you tap **Block**, with
no check needed, and nothing fetches it (the hourly check, the slow archive, *Fetch*). A chapter an unblocked
group has also released stays, and its copy becomes that group's. **Unblock** brings the hidden chapters back
just as fast, as chapters you can fetch. The same goes for a group blocked for every series under **Admin →
Settings → Downloads → Scanlation groups**.

Blocking never deletes a file by itself. When a block leaves chapters on the shelf that only blocked groups released —
a troll upload numbered 340 on a series at 240, say — the sheet says so under the groups: *2 downloaded chapters are
only from blocked groups. Remove them completely, as if they had never been downloaded?* (with how many readers lose
their history on them), and the **Scanlation groups** editor asks the same for every series once you save
([#396](https://github.com/AngeloSha/uchiyomi/issues/396)). **Remove completely** takes the file, the chapter row,
everyone's progress, bookmarks and offline copies on it, and its read marks — as if it had never been fetched; the
number is free again, so unblocking later makes it an ordinary chapter the sources can fetch. **Keep** leaves them:
they stay readable, and a chapter of theirs you had already deleted stays off the series page and the list Mihon
reads. Only a file the group's copy put in the download folder goes: a chapter an unblocked group also released, a
file holding several chapters, and a library you built by hand are never touched.

The question names the chapters it would remove (*Ch. 340, 341*, by series in the editor, the rest as *+3 more*).
A wrong number often spreads: other groups copy it. Such a chapter qualifies once **every** group that lists it is
blocked, and not while one unblocked group still has it. Block the last of them under **Translated by** and the sheet
asks at once, under that group's row. The question under the groups stays too, for when you decide later.

**Block group and remove…** does both from the chapter itself. It is in a downloaded chapter's **⋯** menu (or
long-press), and in the select bar for several chapters at once. It lists every group behind the chapters, all ticked:
the file's own group and every group that lists the same number. Untick any you want to keep. It then shows which
chapters would go, by number, before anything happens. **Block and remove** blocks the ticked groups for this series
only, as Block under *Translated by* does, and removes exactly the chapters it showed. If an unblocked group still has
a chapter, it is not removed, and the button just says **Block**.

It works on a chapter that was never downloaded too: a wrong number the sources list whose download keeps failing,
because its source is down, say. It is in that row's **⋯** menu, and you can pick it in the select bar. There is no
file to remove. Once only blocked groups list it, it leaves the series page and Mihon's list, and its failed downloads
and read marks are cleared. Unblocking the group brings it back as an ordinary chapter.

**In the series' language** (since v0.62.0). A copy known to be in another language than the series' is never
taken, exactly like a blocked group's: a Spanish copy never fills a chapter of an English series, whichever source
ranks first. A copy's language is known when its source names it — MangaDex for each chapter, an extension or a site
for all of its chapters — and a copy whose language is not known (a site that does not say, an extension source in
every language) is still taken. A chapter that exists only in another language is left out as a blocked one is, and
**Fetch** on it says *That chapter is only in another language than the series. Pick a copy under Versions to fetch it
anyway.*; the chapter's **Versions** mark such a copy with its language, in amber. The rule needs a source that serves
the series' language: a series whose every source is in another language — its language set by hand to the
original, Korean for a manhwa you read in English, say — updates as it always did. Changing a series' language in
*Edit details* re-picks its chapters at once. And from an extension source in every language, which lists one copy
per translation of each number, Uchiyomi keeps to the group of the latest chapters you have, and so to their
language, where it used to take whichever translation came out first.

In v0.55.8 the preference and every affected stored chapter choice change together. If the rebuild cannot finish,
nothing is saved and the page reports the failure; a concurrent check cannot put an older blocklist back over the new
one. Unblocking restores whether a chapter was naturally available, held or covered by another split, rather than
turning every row available. Fetch, slow-archive recovery, partial repair and same-release rotation all obey the same
block. The one exception is a copy you deliberately tap in **Versions**: that named copy may be blocked, but it is
pinned and never falls back to a different source.

**Patience** is how long a new chapter waits for a preferred group before the best available copy is
fetched instead. The default is 2 days, which is roughly how far behind the second group on a popular
title runs; 0 takes the best copy available at once. A series only ever waits when it has a preferred
group to wait for — with no ranking, nothing is held — and the wait is judged from the release date the
source shows, so a chapter that has already been out for longer than the patience is fetched on the next
check. A chapter being held still counts in the line's *{n} not here yet*, and its grey row says *waiting
for {group} · {n} days left*, so a hold never reads as *up to date*.

A chapter already on disk is never replaced, whoever released it: a preferred group's copy appearing later
is not a missing chapter. The group's name is written into each new file as `<Translator>` in its
`ComicInfo.xml`, and shown on the chapter row, so Komga, Kavita and Mihon see it too. Sources with no group
information — the built-in engines and sites added by URL — are unaffected: nothing changes for them, and
files downloaded before v0.31.0 show no group either.

**Use server defaults**, in the sheet's footer, drops everything the series set for itself — ranking, blocks and
patience; the defaults themselves live under
**Admin → Settings → Downloads → Scanlation groups** (the two lists and the patience share one *Save scanlator defaults* button —
the only Save button on that tab). The two combine sensibly: a group blocked on the server is blocked in
every series, a series with its own ranking ignores the server's ranking, and a series with no patience of
its own uses the server's.

**Upgrading to your preferred group** (since v0.47.0, off by default). Patience only goes so far: when the
wait is over a new chapter is taken from whoever has it, and until now a copy from the group you prefer that
turned up a day later was never looked at again. Switch on **Admin → Settings → Downloads → Scanlation groups → Upgrade
chapters to a preferred group** and the nightly repair does that second look: a chapter you already have from
another group is replaced when a group you rank higher has released it on a source the series follows. It is
careful — only files Uchiyomi downloaded itself, never a copy with fewer pages than the file you have (a
one-page "chapter removed" notice from the right group does not win), never one that arrives incomplete,
never a chapter someone picked a version for by hand (*Replace…*, or a pick in the versions list), ten a
night, and a chapter whose swap failed is left for a week. Reading progress and bookmarks stay.

The nightly upgrade never touches a chapter whose file has **no group**: that file could already be the preferred
group's copy, and treating "no group" as worse would download your whole library again.

**Replace with preferred copies** ([#530](https://github.com/AngeloSha/uchiyomi/issues/530)) handles that case, for
one series, when you ask. Some sources never name a group, so everything you downloaded from them has none, and the
chapter list shows *2 versions* on each chapter once you follow a source that has your group. Open **Sources &
translations** on the series page (admins only, and only once a group is ranked there or on the server). The key sits
under **Translated by**. When you press it, it first counts and asks: *12 chapters with no group have a copy from a
group you prefer on another source.*, with their numbers. Nothing changes until you press **Replace**. A chapter
counts only when all three are true:

- the chapter's own source lists it with no group either. If that source names a group, or no longer lists the
  chapter, the file may well be your group's copy, and it stays;
- the replacement comes from a *different* source the series follows, never a second post on the same site;
- its group is one you **Prefer** (ranked, not blocked). A named group you have not ranked is no better than no name.

Everything else works as in the nightly upgrade. Only files Uchiyomi downloaded are replaced. A chapter picked by
hand, hidden or missing pages is never touched, and neither is a series whose updates are paused. The chapter list
is checked again first. A copy with fewer pages than your file is never taken, and neither is one that arrives
incomplete. A chapter whose attempt fails waits a week, and the count tells you how many are waiting. One press
replaces up to 50 chapters (`REPAIR_PREFERRED_MAX`). A series with 200 such chapters takes a few presses, and the
question says so. The work runs as a repair: the sheet shows *Replacing… · 3 of 12 · Ch. 41* with a **Stop** key, and
**Library → Downloads** shows the run with its Cancel. When it ends, the sheet says what it did: *Replaced 11
chapters · 1 chapter kept unchanged*. Reading progress and bookmarks stay. The switch above is not needed and is not
changed. Nothing happens unless you press the key.

**Borrowing chapter names** (since v0.47.0, from a pull request by @Squeaks72, off by default). Some sources
publish no chapter titles at all — every row reads *Ch. 12* — while another source has had *Romance Dawn*
all along. Switch on **Admin → Settings → Series & chapters → Borrow chapter names from other sources**, or tick
the box on one series' *Sources & translations* sheet, and the nightly repair looks for a source that carries
the same work and takes the names from it.

The hazard is numbering, not names: past the point where two sources number a work differently, every
borrowed name would be wrong — and a plausible wrong title is exactly what you pick the next chapter by. So
a donor has to pass the same check a source must pass before Uchiyomi will *follow* it: its own title is this
series' title, and its numbering lines up with yours both ways. Names are matched by exact number, only from
a source in the same language, and only for chapters that have no name at all. A borrowed name never touches
the file or the chapter list's own title, the chapter's own source naming it later always wins, and switching
the box off takes back exactly the names that were borrowed. A search that finds no donor is not repeated for
a week.

### Following a second source

A series is added from one source, and that source is where new chapters come from. When it is slow, or
stops carrying a title, an admin can **follow** a second source for the same series: on every check the
updater merges both chapter lists and takes each missing chapter from whichever source has it, so a series
whose main source is in a cooldown still updates from the other one.

There are two ways in, and both go through the same judgement, made on the server — never a bare "follow
this": a source that numbers a different story 1..N would look right in every listing, and each "new
chapter" from it would be the wrong book. A series numbered by posting order (see *Chapter numbering* below)
follows no second source at all, since v0.49.0: another site's numbers do not line up with its posts, so the
sources it already follows are kept but not asked, and a new follow is refused with that reason.

- **Find missing chapters**, in the series page's **More → Chapters**. Every source it scans and finds to line up with the
  chapters you already hold — at least 90% of your chapter numbers listed there, and the numbering
  agreeing — is offered with **Also follow this source**; one that is already followed says so. You are
  looking at each candidate, so the title's spelling on the other source is yours to judge. Since v0.48.3 a
  source that has chapters you lack — holes, or chapters after your last one — also shows them as a picker
  (runs of chapters as chips, all selected, *⋯* to pick one by one) with one button that downloads the
  selection **now**: *Download* for the series' own source or one it already follows (the best copy of each
  chapter across them), *Follow and download* for one it does not follow yet. Following on its own downloads
  nothing until the next check; it lists the source's chapters on the series page straight away, as rows you
  can fetch. Since v0.79.0 a chapter whose site is cooling down comes from another source the series follows that has
  it. With none, and *Finish downloads on their own* on, it downloads on its own when the site is ready, and the
  dialog says so.
- **The add dialog**, at the moment an admin adds a series (section 6). When it already holds the list of
  sources that carry the title, the options step offers **Also check the other sources that carry this
  title**; with the switch on, the sources it found are checked once the series' own listing is written,
  each against that listing rather than against files on disk — a fresh add has none — and two rules stand
  in for the person who is not looking. The candidate's own title must be the series' title (exact, or one
  containing the other, other names allowed), or it reads *different title*. Then the numbering: with an
  exact title and a listing of at least ten numbers, the candidate must list at least 90% of them — the
  same 90% rule — and a copy that runs on past this one still follows; with a containing title, or a
  listing shorter than ten, the numbering must agree **both ways**, at least 90% of these numbers listed
  there and at least 90% of its numbers listed here, because coverage one way cannot tell a dense sequel
  from the series it continues — *Tokyo Ghoul:re* lists every chapter of *Tokyo Ghoul* and forty more, and
  a same-named work three hundred chapters long covers a five-chapter listing entirely; both read
  *numbering differs*, with the lower of the two shares as the percentage shown, while *(Official)* at 22
  chapters for 20 still follows. Sources are followed up to the series' limit (*How many*, below). Nothing is
  searched for this; only the sources the dialog already found are asked, each for its page and chapter list.

**How many** (since v0.89.0, #305). A series follows up to three sources besides its main one. An admin can allow
more, up to 25 since v0.105.0 (ten before), or fewer, in **Admin → Settings → Downloads → More options → Other sources
per series**; the number counts the sources you follow and the ones Uchiyomi finds on its own alike. The first three
it follows are asked at every library update. The rest are its backups
([#413](https://github.com/AngeloSha/uchiyomi/issues/413)): while the series has nothing missing they are asked once a
day, so a long list of them does not make every update longer; once it is missing chapters, or when nothing ahead of
them answers, they are asked like the others, and **Check now** asks them all. Lowering the number unfollows nothing: a
series that follows more keeps its sources, and follows no new one while it is over the number.

**In the series' language only** (since v0.52.0). A series follows sources in its own language: the add dialog's
check, the hunt for a missing chapter and Find other sources never follow a source in another, and Find missing
chapters never offers one, because its chapters would be mixed in, one language per number by chance. A series' own
source always passes. A source in every language passes only an admin's own follow, *Make main* or a merge: since
v0.62.0 nothing follows one automatically, because nothing says which of its copies is in which language. To read a title in two languages, add the
other as an edition (*Reading a series in two languages*, below); a follow refused for its language offers
**Add it as an edition**.

The **Sources** list at the top of *Sources
& translations* shows what is followed — *main* for the source the series was added from, *also checked*
for one you followed yourself, *followed for you* for one the add dialog followed — with the chapter count
each last showed, when it was checked, and, for admins, an × to stop following it, whichever way it came in;
chapters already downloaded stay when a source is dropped. *Edit details* keeps only the auto-update switch.

Once a series has more than one source, a chapter's caption says *via {source}* when it did not come from
the main one, the line's *{n} not here yet* counts the chapters missing across all of the followed sources,
and the scanlator preferences above apply to the merged list — so a group you prefer is taken from whichever
source carries it.

### Other names

A series often goes by more than one name: its English title, a romanisation, the name another site files it
under. A search under one of them misses the site that uses another. Since v0.49.1 a series keeps its **other
names**, and every search for another source uses them (the idea, and the way they are read from a source's
description, are from @TIGamingTV's pull request [#119](https://github.com/AngeloSha/uchiyomi/pull/119)).

- **Where they come from.** From the main source's description, when it has an *Alternative Titles:* line or one
  like it: read when the series is added and whenever that source's details are read again, in Latin letters only,
  at most twenty. From a tracker import's synonyms, when the import adds the series. And from an admin, under
  **Other names** in the *Sources & translations* sheet (below *Translated by*): type a name and press **Add**. Each
  name says where it came from (*from a source's description*, *added by an admin*, *from an import*).
- **Removing one.** The × beside a name removes it, and it stays removed: reading the description again does not
  bring it back, whichever way it came in. Typing it again brings it back, as yours.
- **What a name must be.** At least five letters or digits, in Latin letters (English or romanised). The sheet
  says why under the field (*Too short: a name needs at least 5 letters or digits.*, *Only names in Latin letters
  can be matched: English or romanised.*, *This series already has that name.*).
- **Where they are used.** *Find missing chapters* searches under the title, up to three other names and then what
  you typed; the add dialog's check of the other sources, the nightly search for failed chapters, borrowed chapter
  names and *Find other sources* (below) use them too. An other name must match a candidate's title **exactly**,
  never by one containing the other (a sequel's page can list its parent's name), and the chapter numbers must
  still line up.

### Find other sources

When a source goes away for good — it closed, or it has served only its own *temporarily offline* page for days —
every series that came from it stops getting new chapters, and following a second source one series at a time is
an afternoon's work in a large library. **Find other sources** (admins, since v0.49.1) does it for many series at
once, calmly. The idea is @TIGamingTV's ([#119](https://github.com/AngeloSha/uchiyomi/pull/119)).

- **Where to start it.** On **Admin → Health**, the row of a failing or switched-off source under *Source health*,
  and a row under *Series that can no longer update* whose reason is its source, carry **Find other sources (189
  series)**: every series whose main source it is. In the **Library**, select series and choose **Find other
  sources** under **More**. On a series page, **Find more sources** in the *Sources & translations* sheet (under
  *Other names*) does it for that one series. Health's key says beforehand what it does, how, and how long it can
  take, at most about a minute and a half per series (*Up to 5 hours* for 189).
- **What a run does.** One run at a time on the server, in the background: one series at a time, 1.5 seconds
  apart, waiting while a chapter sweep, a library repair or the daily source check runs. For each series it
  searches under the title and up to three other names, in your source order, and never asks the series' main
  source (the one that is down), a source it already follows, or one that is switched off or cooling down. It asks
  every other source you as an admin can reach, including extensions that mark themselves 18+ (most manhwa
  extensions do), as Discover and **Follow** on a series page do. A series with no other names stored is first given
  the ones its source's description lists. A candidate must pass the same check as any second source
  (*Following a second source*): its title, then its chapter numbers. A series follows at most three other sources
  unless an admin allows more (*How many*, under *Following a second source*), the run stops looking once the series is full, and it gives each
  series at most 90 seconds. A series numbered by posting order is skipped: it follows no other source.
- **Afterwards**, each series that gained a source has its chapter list read again, 1.5 seconds apart, so the next
  scheduled check fetches its new chapters without a burst, and Health checks itself again.
- **Watching it.** **Library → Downloads** lists the run under *Server tasks* as *Other-source search*: how many
  series of how many, how many sources it has followed, the series it is on or what it is waiting for (*Waiting for
  the scheduled check to finish*), and **Stop**, which stops it at once. Health's row, and a card under the checks,
  show the same. It never turns the Library ring: it downloads nothing itself.
- **The results.** **Show results** opens them in four sections. *New sources*: each series and the sources it now
  follows, with how many chapters each lists. *Nothing found*, and why: no other source lists it under its title or
  other names; one did, but its title or chapter numbers did not match; no other source answered; or no other
  source lists it besides the one it already follows. *Skipped*: numbered by posting order, already following as
  many sources as a series may, fewer than 3 chapters to compare, or no other source that could be asked. *Not
  tried*: the search was stopped, ran out of time or was interrupted by a restart before it got there (or the series
  was removed or merged meanwhile) — never *not found* — with **Search the {n} series not tried**. *Earlier searches* lists the runs before it; the server
  keeps the last 20.
- **Why a series found nothing, in detail** (since v0.92.0, [#316](https://github.com/AngeloSha/uchiyomi/issues/316)).
  Set `LOG_LEVEL=debug` in `.env` and restart, and the server log (`docker logs uchiyomi`) says for each series what
  the run did: the names it searched each source under, what each source answered (the first few titles), which
  result it took, and why a match was refused — its own title was not this series', or its chapter numbers did not
  line up, with how many of yours it lists and how many of its yours does. The lines start `[find]`. Set it back
  when you are done: the log is long at debug.
- **A site's own name for a series** (since v0.95.0, [#316](https://github.com/AngeloSha/uchiyomi/issues/316)). A site
  sometimes lists a series under a name it does not have here: *Revenge of the Iron-Blooded Sword Hound* is *Revenge of
  the Baskerville Bloodhound* on three sites. A run started with **Let me review each match first** proposes such a
  series, in amber with its cover, when the site gave it first for two or more of the series' names and its chapter
  numbers line up both ways. Follow it if the covers show the same series: that also keeps the site's name as one of
  the series' other names, so the next search finds it under that name on other sites too. An automatic run never
  follows one: chapter numbers alone cannot tell two series of the same length apart.
- **A restart** stops a run the way **Stop** does: what it followed stays followed, and the series it never reached
  are listed as not tried.

### Preferring one source

When two followed sources both have a chapter and your scanlator preferences do not decide between the
copies, the source the series was added from used to win. A **source order** changes that (since v0.47.0,
from a pull request by @Squeaks72): **Admin → Settings → Downloads → Source order** ranks sources for the whole server
(↑ ↓ to move one, ✕ to take it off, a chip to add one), and an admin can override it for one series with the
source chips in its *Sources & translations* sheet — tapping one makes it that series' first choice, **Use
the server default** clears it. A series' own order replaces the server's rather than merging with it, and
a source the order does not name ranks below every one it does.

It only decides where chapters you **do not have yet** come from. A chapter already downloaded is never
fetched again because another source ranks higher. An order is kept exactly as saved, including a source
that is not available at the moment (an extension while the extension engine restarts, say): it is listed
as *Not available right now* and keeps its place until you take it off.

### Reading a series in two languages

Since v0.52.0 a series can be in your library in more than one language — Blue Lock in English and in Spanish,
say. Each language is its own **edition**: a series of its own, with its own folder, chapters, sources and reading
progress, so reading the Spanish edition never touches where you are in the English one. The Library shows **one
card** for them — the edition you read last, or the first one added until you have read either — with the languages
under its title (*EN · ES-419*).

- **Adding one.** In *Sources & translations*, the **Languages** section says which language the series is in and
  offers **Add a language**: pick one of the languages your sources offer, then the title in it. Or add it from
  Discover: a card whose title you have in another language stays addable, marked *EN in library*, and picking its
  Spanish source adds the Spanish edition. When the source does not say what language it is in, you are asked.
- **Switching.** The series page shows a row of language chips under the title — *Spanish · Ch. 12* says how far
  you have read there. The reader's chapter list has the same chips: one opens the chapter you are on in the other
  edition, or that edition's page at the chapter when the server does not have it yet.
- **Admins** set a series' language in *Edit details* (**Language**), link two series already here as editions from
  Health (**Link as editions**, offered on a duplicate pair in two languages), and unlink one with the × in the
  Languages section; it stays in the library as a series of its own. The age rating and *Always show* set in *Edit
  details* apply to every edition, so an 18+ work is 18+ in each language.

### Mark caught up

For a series already in your library, **Mark caught up** (an admin's, in *Edit details* next to Auto-update) stops
the updater fetching what is already out — the whole back catalogue — and keeps it fetching every new chapter, the
way *Nothing yet* does when you add one. It says what it will do before it does it, and **Undo** puts things back as
they were. Chapters already here stay, and older ones can still be fetched from the chapter list.

### When a source or page fails

The downloader learns a source's pace. A 429 makes later chapters use one page worker and longer gaps, one
chapter at a time, and the current chapter waits and resumes from its remaining pages; a chapter running beside it
waits as long. Since v0.55.3 the slower pace is kept: at least an hour, and it comes back up a step at a time only
after ten chapters in a row came down whole at it — a site that kept refusing used to be asked at full speed again
ten minutes later. Two sources whose pages come from the same image server share one pace (Natomanga and
Mangakakalot do), and **Admin → Health** says *Downloading slowly: the site asked for fewer requests* on the
source's row under *Source health* while it lasts. If a normal failure still wins, Uchiyomi
tries the same chapter on at most three sources the series already follows (up to four when an admin allows more);
the download card says which source it switched from and to. It does not switch a version you explicitly picked, and a 403 or 429 is a
refusal: the source cools down, no partial is saved and no new source is hunted. If the series already
follows another source with the chapter, that copy may keep the queue moving.

**Several sites, one release.** Since v0.55.4 ([#158](https://github.com/AngeloSha/uchiyomi/discussions/158)), a Fetch
— *Fetch all {n}*, a chapter's *Fetch*, a *Try again* — of a series that follows more than one source carrying the
same release (the same scanlation group; or, on sites that name none, the same language and page count) takes its
chapters from those sources in turn rather than all from one: the one the Fetch has asked least, a site downloading at
full speed before one that is slowed, and up to three chapters at once, one per image server, so two sites fill the
series side by side. Two sites whose pages come from one image server count as one. A site that is switched off,
cooling down, refusing or above your age limit is skipped, and nothing moves for a version you picked by name, for a
series with its own source order (*Preferring one source*) or for one numbered by posting order. The download card
counts them as one job. The slow archive takes turns the same way (*Fetching a whole series slowly*, below). A label
that stands where a group's name goes ("Unofficial", "Unknown") names no group (v0.55.7).

If at least four pages in five arrived after an ordinary page failure, the chapter is kept with a numbered
placeholder at every missing position rather than thrown away. Its row says how many pages are missing. The
reader never hides a missing placeholder — even when that position was also marked as a repeated page — and
labels it *Page {n} could not be fetched* and *It will be retried automatically.* The nightly update pass tries only those missing indices and
heals at most ten partial chapters at a time; once every real page lands, the badge and captions disappear.

**Downloads that finish on their own** (**Admin → Settings → Downloads → Finish downloads on their own**, on
by default). Uchiyomi keeps downloading until every chapter of a series is here, whether the series came from Discover,
*Find missing chapters* or the library update:

- **A slow or blocked site doesn't hold a series up.** When a site is slow, refusing (a rate limit or a block) or
  missing chapters, the chapters come from the other sources the series follows. What only that site has waits, and is
  fetched as soon as the site is ready again.
- **It finds another source when none can help.** In the background, it looks for the series on your other installed
  sources (in the series' language, and no 18+ source for a series that isn't) and adds one that has the missing
  chapters. The series keeps its main source; the new one only fills in. When none of your installed sources has it,
  it tries a few extensions from your repository: the best matches first, at most one an hour and six a day, and never
  an 18+ one for a series that isn't. One that has the series stays as a backup (below); the others are removed at once
  and not tried for that series again for a month.
- **You can see what it did.** A source it added is marked *followed for you* on the series' Sources list, with when
  and why. Press × to remove it: it is never added back for that series. Health says it too where a gap is waiting.
- **Extensions it added are backups.** An extension Uchiyomi installed by itself (*Fix everything* or the search above) is a backup:
  it isn't shown in Discover, it stays while a series needs it, and it's removed after 3 days without use (never while
  a series uses it as its main source). When that series is stuck again, the backup is put back. To keep one, open it
  under **Admin → Sources → Added by Uchiyomi** and press **Keep**. One you remove yourself is never added again.
- **Off,** chapters come only with the library update, from the sources you picked.

It goes back for what is left every quarter of an hour, a few series at once on different sites, and gives way when
the library update, the nightly repair, *Fix everything* or *Find other sources* needs the sources. The rarely needed
tuning settings are under *Downloading* in [CONFIGURATION.md](CONFIGURATION.md).

### What is downloading, and stopping it

While a chapter downloads, its card and the series page show pages received, a progress bar and an estimated
time left for the whole download once enough pages have arrived to estimate a rate. The library ring also
advances within a chapter instead of waiting for it to finish.

Everything the server is fetching, whoever started it, is under **Library → Downloads** (since v0.49.0; it used
to be a small pill in the bottom corner). While something comes in, the **Library** tab's icon on a phone wears
a thin ring that fills as the chapters land, with a small count of the series being fetched; on a computer the
same ring sits on the sidebar's **Library** icon, and the open sidebar has a **Downloads** link under it. An amber dot on it
means a download of yours failed (any download, for an admin). The **slow archive** never turns the ring: while
an archive is the only thing working, the ring is a still, amber mark with an hourglass (a paused one puts no mark
on it at all). On the Library page, the **Series |
Downloads** switch under the title changes between your series and this view; the address remembers which, so
Back and a shared link land on the same one.

The view shows each series as its cover with a ring, like an app being installed, in up to five sections:

- **Running now** — what is downloading now: your adds and Fetches (the ring fills with *chapters done / chapters
  asked for*), and the series the server is fetching by itself — the scheduled check, *Check for new chapters*,
  a source you followed from *Find missing chapters*, the repair, *Fetch newest* (the ring turns). Under each
  cover: the chapter coming in and from where, or *Waiting for {source}* between chapters.
- **Queued** — series whose chapters are all waiting their turn at a busy source, and every series the slow
  archive is working through, as a cover under a still amber ring (see the next section).
- **Needs attention** — a download that failed, with why, **Try again** (fetches exactly the chapters it did
  not land), **Dismiss** and **Open**; chapters that could not be saved and did not arrive later from another
  source, with the same three keys from the start (since v0.50.0 — before, *Dismiss* came only with a *Try
  again*); a slow archive that is stuck, or finished with chapters it could not fetch; a server task that stopped
  with an error. *Dismiss* is for whoever started the download and for admins, so the scheduled check's failures
  are an admin's to dismiss. Chapters that keep failing are Health's to track (Admin → Health).
- **Server tasks** — the scheduled check, the library repair (with the step it is on), a bulk *Fetch newest* and,
  for an admin, a *Find other sources* run (*Other-source search*, with **Show results**): how far each has got, how
  many chapters it saved (or sources it followed), which series it is on and when it started.
- **Came in today** — what arrived, one cover per series, with the chapters, what started it and when; the slow
  archive's chapters are summed up in one line per series (*Slow archive: 12 chapters today*). It survives a
  restart of the server.

Each download you started has a **Cancel** (the round × on its cover), and an admin sees one on everybody's.
Cancel stops it **after the chapter in flight** — a file is never left half-written — so the cover says
*Stopping after this chapter…* for as long as that chapter takes; what already arrived stays, and the download
is then listed under Came in today saying how far it got. A re-fetch you cancel puts back every old copy it had
set aside and not yet replaced. A server task has a Cancel too, for an admin and for whoever started a bulk
*Fetch newest*.

Each series page shows its own downloads in a slim band above the chapter list, whoever started them, with a
Cancel when it is yours to stop and **See all** into Library → Downloads; grey chapters turn into chapters as
they land. Discover's strip still shows the last few minutes of adds, each leading to its series or its cover
in the view.

**Who sees what.** You see the series you can open; a brand-new add whose first chapter has not landed yet is
shown to whoever added it and to admins. A failed download is shown only to whoever started it and to admins,
and only they can dismiss it. Server tasks are an admin's, plus a bulk *Fetch newest* for whoever started it.
Members who may not add series see none of this: no ring, no switch.

Open **Offline** to see the chapters saved on this device for reading without a connection.

### Fetching a whole series slowly: the slow archive

Since v0.49.0 ([#117](https://github.com/AngeloSha/uchiyomi/issues/117)). *Fetch all* on a long series, or *All*
in the add dialog, is a burst — every chapter as fast as the site allows — and a site that sees bursts starts
refusing. The **slow archive** is the other way to the same chapters: one at a time, with the pauses a person
reading would take, over nights or days.

**Queueing a series.** Admins and anyone who may download can queue a series they can open, as long as every
source it follows is inside their age limit:

- in the add dialog, the **Archive the rest slowly** switch under *Chapters to fetch now* (section 6) — off until
  you switch it on, and not there for *All*, which leaves nothing over;
- on a series page, **More → Archive slowly**, and beside *Fetch all {n}* on the line of older
  chapters — while the sources list chapters this server does not hold and no archive is on the series yet;
- in a cover's menu (right-click it, or press and hold);
- over a selection on the Library page (section 3).

A message says what came of it: *Archiving {title} slowly*, *Already being archived slowly*, or *Nothing older to
fetch* when the sources list nothing the server lacks. What the archive takes is fixed when it is queued: on a
*Latest N* or *Nothing yet* series, everything below where it started; on any other series, every chapter the
sources listed then that this server does not hold. Chapters released after that stay the scheduled check's. It
fills upward from the oldest, except on a series whose newest chapters are already here and its oldest are not
(a *Latest N* add): that one grows downward from them, newest first, so it never has a hole in the middle. A series
whose chapter list has not been read yet reads it first.

**The pace.** Four chapters an hour from each site by default (the setting is below): one page at a time with a
random pause of 1.5 to 4 seconds between pages, a break drawn at random after each chapter — never under 45
seconds — and now and then a long one of 20 to 45 minutes. That comes to about 96 chapters a day from one site, so
1,000 take about ten days. Several sites are archived side by side, one chapter in flight on each and at most three
sites at once; the series queued on one site take turns, so ten of them share its four chapters an hour.

**One release on several sites.** Since v0.55.4 ([#158](https://github.com/AngeloSha/uchiyomi/discussions/158)), a
series that follows more than one source takes its chapters from them in turn when they carry the same release: the
same scanlation group, or — on sites that name no group, as most aggregators don't — no group, the same language and
the same page count wherever both say. Since v0.55.7 a label that stands where a group goes ("Unofficial", "Unknown",
"No group", "None", "N/A") counts as no group, so two sites that both say "Unofficial" are paired by their page counts,
never by the label alone. While one site is in its break the next chapter comes from another, the one that
was asked longest ago, so a series on two such sites is archived about twice as fast while each site still sees only
its own pace. Two sites whose pages come from one image server (Natomanga and Mangakakalot share one) count as one site:
one chapter at a time between them, and a break or a refusal on either holds both. It never takes another group's copy
this way, never one from a site above the age limit of whoever queued the series or an 18+ site for a series that is
not 18+, and never at all for a series with its own source order (*Preferring one source*) or numbered by posting
order. Its estimate is shared among the sites it takes turns on, and it goes under *Needs attention* for refusals only
when every one of them keeps refusing.

**What it waits for.** A series whose **Auto-update new chapters** is off is not fetched at all: its archive stays queued,
says so, and carries on when it is on again. Otherwise everything else goes first. It stands aside while the scheduled check, the library repair or
the daily source check (or *Test all*) runs; while anyone else downloads from the same site or into the same
series; while the site is cooling down, switched off or not installed; outside the hours it may run; and while the
download disk has less free space than its floor. A site that refuses a chapter (403 or 429) is left alone for an
hour, then three, then twelve, then a day at a time, and the series stays queued; a chapter that keeps failing is
given up after three tries like any other, and shows on Health's *Chapters that would not download*. A series whose
chapter list cannot be read is asked again on the same ladder, never every minute. A restart keeps its place and
its breaks: the next start on each site is written down before a chapter begins, so nothing goes sooner than it
would have. After a restart the archive waits ten minutes before its first look.

**It never goes looking.** It fetches only from the sources a series already follows — it never searches other
sites or follows a new one — and what it brings in is not news: nothing under Updates, no push notification,
nothing in the digests. (A series being archived does rise on Home's *New episodes* rail, which follows the newest
chapter file.)

**Watching it.** In **Library → Downloads**, under **Queued**, each archived series is its cover under a still
amber ring with an hourglass — it fills as chapters land and never turns — with *120 of 900* under it and about how
long is left, or why the whole archive is waiting (*Only runs between 01:00 and 07:00*, in the server's hours;
*Waiting for the scheduled check to finish*). A line above the covers gives the pace (*Slow archive: 4 chapters an
hour per source*), and an admin's **Pause all** / **Resume all** and **Settings**. Tapping a cover says what this
one is doing — *Fetching Ch. 121 now*, *Next chapter in 12 minutes*, *A chapter failed on its site; trying again in
2 hours*, *Waiting for another download from the same site* — which way it fills, about how much more space it
will take, what failed so far and when it started, with **Pause**, **Resume**, **Stop archiving** and **Open
series**. Only whoever queued it and admins get the keys; everyone else who can open the series sees the progress.
The Library ring never turns for an archive (see *What is downloading*, above).

On the series page the band above the chapter list shows the archive — *Archiving slowly · 120 of 900 · About 8
days* — with the same keys and **Details**, and the grey rows it is about to fetch fold into one line,
*Ch. 121–900 · 780 chapters being archived slowly*, with **Show** (next section). While that archive is paused, or
an admin has paused every archive, nothing is fetching them and the line says so: *Ch. 121–900 · 780 chapters in a
paused slow archive*.

**Needs attention** lists an archive whose site keeps refusing, whose source has been missing or switched off for a
day, that waits for disk space (an admin gets **Settings** there), that has been paused for a week, or that has had
its turns for three days with nothing coming in. When nothing is left to fetch the archive is done: it says so on
Came in today for a day, or — if it left chapters behind — stays under Needs attention with why (*3 chapters failed
too many times*, *1 chapter is waiting for a preferred group*, *2 chapters are only from a blocked group*) until you
**Dismiss** it.
Those chapters go back to the tools that handle them: the nightly repair's weekly retry, the release preferences.

**Stopping.** **Stop archiving** asks first; the chapter in flight finishes, and everything that came in stays.
The rest goes back to where it was before: under a *Latest N* or *Nothing yet* floor it waits for you (*Fetch all*,
*Find missing chapters*), otherwise the scheduled check fetches it at its own pace. A series' floor is never
changed while an archive runs; one that finishes lifts it, unless somebody changed it meanwhile.

**Admin → Settings → Downloads → Slow archive** (admins) holds the pace for the whole server, and every change applies at once:

- **Slow archive** — off pauses every archive; nothing queued is lost, and switching it on carries on.
- **Chapters an hour, per source** — 1 to 30, 4 by default, with what that comes to a day and how long 1,000
  chapters take. At the fastest settings the 45-second minimum break sets the pace, and the help counts what
  really fits (about 580 a day at 30, not 720).
- **Only during set hours** — **From** and **Until**, in the server's local time (22 until 6 runs overnight; the
  same hour at both ends means any time). Off by default.
- **Stop when free space is below (GB)** — 20 by default, with the space free now. Chapters you fetch yourself are
  not held to it (they stop at the downloader's own `MIN_FREE_GB`).
- **How the slow archive works** — the rules above, in five lines.

On the desktop app the archive runs only while Uchiyomi does — its window or the tray — and never keeps the
computer awake, so a PC that sleeps at night is rarely inside a night-time window; its first look after the app
starts comes three minutes in. Health does not report the gaps an archive is filling as problems (section 8).

### Downloads & politeness

**Admin → Settings → Downloads → More options → Downloads & politeness** (admins) gathers what keeps the server gentle
with sites in one place:

- **Limits set by the server** — the numbers that only environment variables set, with the value this server is
  running on: pages of a chapter fetched at once (`SUWAYOMI_PAGE_CONCURRENCY`), how long a source gets to answer the
  latest-chapters check and a test (`SOURCE_LATEST_TIMEOUT_MS`, `SOURCE_TEST_TIMEOUT_MS`), library folders scanned
  at once (`SCAN_CONCURRENCY`), nightly backups kept (`BACKUP_KEEP`) and the image cache's size cap
  (`CACHE_MAX_BYTES`). They are read-only here; change them in the container's settings and restart. Only these
  numbers are shown, never a password or key.
- **Blocked sources** — every source that is refusing requests or cooling down right now, the same list the *Sources*
  tab shows, with **Unblock** to try it again at once (the same button as on the source's own sheet).

### Chapters the sources have that you don't

The chapter list also shows, greyed out, every chapter the followed sources list that this server does not
hold. Each grey row's caption says why it is not here:

- **not here yet · {group}** — the source lists it and nothing stands in the way; the next check will take
  it, or *Fetch* takes it now (tap the cloud icon on the row, or select the rows and *Fetch*). The group
  named is the one whose copy the rules would take.
- **waiting for {group} · {n} days left** — a copy exists, but only from a group you did not rank, and the
  series' *patience* has not run out yet (see *Choosing a scanlation group*); the group named is your first
  choice that is not blocked, and the days are counted from the oldest copy on offer from a group that is
  not blocked — a blocked group's older copy was never a candidate, so it does not shorten the wait. The
  countdown is judged with today's rules against a hold decided at the last check, so after you change the
  patience it can read *0 days left* until the next sweep. A hold the server cannot put a name to says
  *waiting for a preferred group*.
- **failed {n} times**, in amber — the download was attempted and gave up; the updater will not try again on
  its own. *Fetch* resets that and tries once more. Admins see the last error at the top of the chapter's
  sheet.
- **only a blocked group has it · {group}** — no longer shown: a chapter only blocked groups released leaves the
  list as soon as the group is blocked (see *Sources & translations* above), and comes back when it is unblocked.
- **another split · {group} · via {source}** (since v0.50.0; the row's tooltip says *another split of a chapter you
  have*) — a followed site splits or numbers this chapter's parts differently, and the chapter is already here
  the other way: its 78.1 … 78.9 beside the 78 you have as one file. The updater leaves it alone and it is not
  counted in *{n} not here yet*; the cloud icon still fetches it if you want that site's copy too. With nothing of
  the chapter here yet it reads **another site’s split** (*another site’s split of this chapter*): the parts of
  the site that comes first are fetched instead. See *Parts that sites number differently* below.
- Chapters **below the "Latest N" floor** of a series added as *Latest N* (or as *Nothing yet*) fold into
  one line, `Ch. 1–40 · 40 older chapters not here yet`. **Show** expands it into real grey rows, each with
  the cloud icon and its own sheet, folded past fifty into *Show all*; **Fetch all {n}** on the line takes
  the whole run, for anyone who may download — a run longer than 300 goes to the server in batches of 300
  sent one after another, since the server runs one fetch job per series at a time, under one toast
  (*Fetching {n} chapters…*) and stopping at the first batch that fails; **More → Find missing chapters** still
  works too. On a series with no chapter on disk the line starts open, since it is all there is,
  and stays open when you flip *Oldest/Newest*. **Archive slowly** beside *Fetch all* hands the same chapters to
  the slow archive instead (since v0.49.0; see *Fetching a whole series slowly* above).
- Chapters **the slow archive is about to fetch** fold the same way into a line of their own, `Ch. 121–900 · 780
  chapters being archived slowly · 120 of 900`, with **Show** and nothing to press: the archive takes them, and
  its keys are on the band above the list. While it is paused, or every archive is, the line reads `Ch. 121–900 ·
  780 chapters in a paused slow archive · 120 of 900`, for everyone who can open the series. A chapter it will not
  take — one that failed three times, is held for a group, or only a blocked group released — is not in that line.

Nothing is asked of a source when you open the page. The listing is what the last check saw — the nightly
sweep, or *Check now* — and the line under the title says how old it is on a wide screen (*checked 2 hours
ago*); the *Sources* rows in its sheet say it on any screen. A series that has never been checked shows no
grey rows and the line says *not checked yet*; *Check now* is how to get them. (A series added as *Nothing
yet* is the exception: the add itself was its first check, so its older-chapters line, its count and the
time of that check are there from the start.) A followed source that was in a cooldown at the last check, or
did not answer it, keeps the chapters it listed before (since v0.79.0), so they stay on the page; one that is
failing, switched off or no longer installed does not.

The **Filter** chip's switch, **Show chapters not on the server yet**, hides or shows the grey rows on this
device. Members see them too — a grey row is how anyone can tell the difference between "the source has not
released it" and "it is held for a group" — but only people who may download can fetch. For them every grey
row (except one only a blocked group has) ends in a cloud icon: tap it and that one chapter is fetched, the
same request the selection bar's *Fetch* makes for many. It is the cloud, not the ⬇ on the rows above — that
arrow saves a chapter to this device, the cloud brings one onto the server. Tapping the row itself opens the
chapter's sheet, next.

#### Parts that sites number differently

A long chapter is often posted in parts, and sites do not agree on how to number them. One writes part 1 as 335
and part 2 as 335.5, another as 335.1 and 335.6, and a third splits chapter 78 into ten parts, 78 and 78.1 to
78.9, where another posts it whole. Since v0.50.0 the updater compares the parts, not just the numbers, before
it decides what is new, so following a second site no longer downloads chapters you already have under its
numbers:

- **Same parts, other numbers.** When a site lists as many parts of a chapter as you have (two or more), under
  other numbers, they are taken as the same parts, in order: its 335.1 and 335.6 are your 335 and 335.5, nothing
  is downloaded, and a part that is missing is saved under your numbering. With nothing on disk yet, the main
  source's numbering decides, then the numbering most of the series' chapters already use, so two sites that
  disagree still give you one copy of each part.
- **Another split of a chapter you have.** A part a site lists at a chapter number you already hold a file for,
  from a different site than that file came from, is shown as *another split* (of a chapter you have) and is not
  downloaded by itself. A part the same site lists beside the chapter it already gave you is a part of its own
  numbering, and is downloaded as before.
- **One split per new chapter.** When nothing of a chapter is here yet and two sites split it into different
  numbers of parts — 540 and 540.5 on one, 540, 540.1 and 540.2 on the other — only the parts of the site that
  comes first in the series' source order (the main source, unless you ranked another first) are downloaded; the
  other site's are shown as *another site’s split*.

None of these rules applies to a series numbered by posting order, or while a numbering change is waiting for you.
Chapters downloaded twice before v0.50.0 are listed by Health's *The same chapter saved twice* check.

**Numbers no site lists** (since v0.78.0). A series that took chapters from two sites numbering them differently can
hold, say, 1 to 576 from one and 883 to 897 from the other, with nothing between: the second site counted every part as
a chapter, so its 883 is a chapter you already have. Health's *Chapter gaps* used to call that 306 chapters missing. It
now counts as missing only the numbers one of the series' sources lists; the rest are said apart on the row, greyed when
they are all it has, as *numbers none of its sources list*, and the reader's *missing chapters* notice leaves them out.
*Fill now* still asks other sources for them, so a chapter a site really has is still found. A series no source has
answered for yet counts every hole, as before.

### Marking chapters you don't have as read

Since v0.43.0 a grey row can be marked read or unread, for the chapters you read somewhere else, or long ago,
and never want on this server. Use the row's own **⋯** menu (**Mark read** / **Mark unread**), or tick grey
rows in **Select** mode: the bar's *Mark read* and *Mark unread* act on grey rows as well as on chapters. A grey
row marked read shows a ✓ in its empty thumbnail, a filled grey dot and a dimmed title, and it stays dashed
and dimmed, because the server still does not have it.

- Marking needs no download permission — it costs no bytes — but it does need a connection. Offline it says
  *Could not mark — try again when online* and nothing is queued.
- **Mark all read** and *Mark previous as read* still mark only the chapters on the server, never grey rows,
  so one tap cannot tick hundreds of listed chapters.
- When a chapter you marked is later downloaded, it becomes an ordinary read chapter, keeping the time you
  marked it. The read-chapter cleanup does not delete the newly downloaded file because of the mark — nor a
  chapter you had already started.
- Marks write no reading events: your stats, streaks, the leaderboard and Wrapped do not change.
- The Library page's bulk **Mark unread** (select series on the shelf) clears a series' marks too; its bulk
  *Mark read* never creates them.
- Merging two series carries the marks to the survivor (where both had one on the same number, the earlier
  time wins). **Forget** deletes them, and a member whose only history there was a mark counts among the
  members' history that is lost.

**What AniList, MyAnimeList and Kitsu are told.** A mark reaches a tracker only when an admin has switched on
**Show missing chapters in Mihon** (section 8), and only as part of a *contiguous* run of read chapters from
the start — a number sent to a tracker cannot be taken back there, so a lone tick far ahead is never sent:

- Chapters read to 12 here, plus a mark on 1000: the tracker is still told **12**.
- Chapters read to 12, plus marks on 13–200: it is told **200**.
- A gap in what the sources list stops the run: a source listing only 951–1000, plus a mark on 951, still
  sends 12.
- A run ending on a fractional mark is rounded down (12.6 sends 12).
- Whether the series is *completed* on the tracker is the tracker's own answer (since v0.61.2, section 10).
- Marking a chapter unread never sends anything, so the tracker stays ahead — the safe direction.

With that switch off, marks never reach a tracker at all, and marking alone sends nothing.

### The chapter sheet: Fetch and Replace…

Since v0.33.0 the listing keeps every copy of a chapter number the followed sources offer, not only the one
the scanlator rules chose: the group, the language, the page count, the release date and the source. Tap a
grey row, or pick **Versions** from the ⋯ menu of a chapter that is here (its caption says *{n} versions*
when the number exists more than once), and a sheet titled with the chapter lists every copy, one row each:
the group with its avatar, a language chip, *{n} pages*, the release date, the source with its favicon, and
one state — *on server* (the copy the file came from), *server's pick* (what the rules would take) or
*blocked group*. On a failed chapter, admins also see *Last error: {reason}* at the top. Since v0.49.0 each copy
leads with its own title whenever the copies' titles differ, and when one source and one group list a number under
two titles the sheet says *These look like different posts that share a number, not versions of one chapter.* —
for an admin with **Number by posting order** (see *Chapter numbering* below). A chapter downloaded since v0.49.0
also remembers the post it came from, so *on server* marks exactly that copy.

**Fetch** beside a copy on a grey row takes exactly that copy, for anyone who may download — on a deleted chapter's
row too, where it lands on the deleted row. **Replace…**
beside a copy of a chapter already here is admins only — and only on a file Uchiyomi downloaded, never one
from a library you built, as with *Fetch again* — and is disabled on the copy already on disk: the sheet
closes, *Replace with this version?* asks, and **Replace** is the *Fetch again* below with the copy named:
the file is set aside, the version you chose is downloaded onto the same row, and everyone's place in it is
kept (on a chapter deleted from the server there is no file to set aside; the copy simply lands on the row).

To judge before you swap, an admin can **compare** first: a chapter row's **⋯** menu has **Replace from another
source…** whenever another source lists a copy of that number. It opens *Compare copies*: the file on this server on the
left, the copy of the source you pick (a chip per copy) on the right, page by page and moving together (arrow keys, or
‹ ›), with each side's page count and a note when they differ. Nothing changes until **Replace with this copy**, which
goes on to the same *Replace with this version?* confirmation.

A pick is an explicit choice of one copy and is treated as one. It ignores patience and resets the retry
cap, as every manual fetch does — and, unlike *Fetch* on the row, it also ignores the blocklist: a copy
marked *blocked group* is fetched when you press *Fetch* beside it, because you pointed at it with the label
in front of you. What it never does is guess: a copy that is not in the last check's listing is refused as
*not listed*, so a version that vanished upstream since the sweep is reported, not swapped for another.

### Chapter numbering: when a source gives many posts one number

Since v0.49.0 ([#116](https://github.com/AngeloSha/uchiyomi/issues/116)). Uchiyomi knows a chapter by its
number, and most sources give every chapter its own. Some do not: the Webtoons extension numbers a post by the first
*ep* or *ch* in its title, so a series posted in parts — Istrevelia's *EP 1 - 29-31*, *E2 - 54-56* — gives many
different posts one number (226 posts on 13 numbers, 73 of them on 7), and every post after the first on a number
used to read as a *version* of it. Such a series is numbered **by posting order** instead: 1 to 226, oldest first,
the numbers the extension's own *Use sequential chapter numbering* switch gives.

**How it is noticed.** Each source's list for a series is judged on its own: at least 12 posts, at least half of
them beyond the first on their number within one group, and one number carrying five or more posts under at least
three different names. Several groups' copies of one chapter, a mirror posted twice on one day and an unnamed
*Chapter 5* beside *Chapter 5: The Return* do not count. That takes a source that says in which order its posts
came, as extension sources do; one that looks this way without saying so, or a weaker case, only gets a note. The
built-in Madara and Manganato engines keep one post per number and drop the rest before Uchiyomi sees them, so
this cannot help there.

**The numbers are kept.** Once a post has a number it keeps it: a post the creator deletes leaves a hole rather
than renaming every chapter after it, and one inserted later takes a number between its neighbours (41.5).
Everything reads these numbers — the files (`Chapter 20.cbz`), the grey rows, versions, *Find missing chapters*,
floors, read marks and what a tracker is told — and a post's title loses the extension's *(ch. N)*, which would
contradict it.

**Adding a series** numbered this way says so in the add dialog (section 6): *Numbered by posting order*, the
sentence why, and both counts side by side, *226 chapters by posting order · 13 by the source's own numbers*. **Keep
the source's numbers** adds it the old way, and the notice then reads *Keeping the source's own numbers*. On a
weaker sign the dialog says *Some posts share a chapter number* and offers **Number by posting order** instead.
Either switch changes the count and the *First* / *Latest* choices with it. Adding a series back into a folder that
still holds its old files never renames them blind: it is added in the source's numbers and waits for a review,
below.

**A series already in your library** is never renamed without an admin. When a check finds its source numbering
it this way, its page says *Chapter numbers need a review*, its listing stays as it was, and nothing new downloads
for it — the scheduled check, *Fetch newest*, *Fetch* and *Find missing chapters* all wait — because every chapter
fetched now would land under a number about to move. An admin opens **Review renumbering**, a sheet with the exact
plan, read fresh from the source and changing nothing:

- how many chapters will be renamed, stay unchanged, or could not be matched, then every move —
  *Ch. 2 → Ch. 20 · E2 - 54-56* — sixty at a time, with **Show all**;
- *Reading progress, bookmarks and notes stay with their chapters*: each file is renamed in place, and its
  chapter keeps its row;
- a chapter no post matches keeps its file, at a free number just after the chapter before it; one matched only by
  the old chapter list is pointed out to check before you confirm (a name Uchiyomi copied from that list into a
  chapter before v0.49.0 is not known as copied, and counts as the chapter's own); when more than one file lands on
  one number, every file is kept and the extra ones are named *Chapter N (2)*;
- when the series is linked to a tracker, that it will be told the highest chapter you finished in the new
  numbers, which can be much higher than before.

**Rename the files** (or **Apply**, when nothing moves) carries it out: the plan is written down before the first
file moves, every file goes to a temporary name and then to its new one, and a crash half-way is finished by the
series' next check; the library scan leaves the folder alone until then. It renames nothing when a file it would
write is already on disk, and a download running into the series makes it wait (*Chapters are being fetched for
this series*). **Keep the source's numbers** instead leaves every file as it is, and the series updates again in
the source's numbers until an admin chooses otherwise.

**The notice on the series page** (everyone who can open the series reads it; the keys are an admin's, with
**Source settings** for an extension source):

- *Numbered by posting order since {date}* — with **Use the source's numbers**, which undoes it after the same
  kind of review and keeps every file: posts that share a number again become `Chapter 7.cbz`, `Chapter 7
  (2).cbz` and so on, and the series stays on the source's numbers.
- *Chapter numbers need a review* — **Review renumbering** or **Keep the source's numbers**.
- *The source's numbers changed* — an extension setting changed how the source numbers its chapters (section 7),
  so the files carry the old numbers; **Review renumbering** matches them to the new ones.
- *Some posts share a chapter number* — a weaker sign; **Number by posting order** shows the plan.

A choice an admin makes on a series is never undone by the detector. **While a series is numbered by posting
order** it takes chapters from that one source: another site numbers the same posts its own way, so following a
second source, searching other sites for its gaps, borrowing chapter names and filling from elsewhere are refused
with that reason — the sources it already followed stay, and are simply not asked. Health's *Chapter numbering*
lists every series waiting for a review (section 8).

### Chapter numbering: when a source counts its specials as chapters

Since v0.103.1 ([#379](https://github.com/AngeloSha/uchiyomi/issues/379)). Some sources number a post by its place
in the series, specials included. On Tapas, *24. The Other Side* comes after three specials, so the source numbers
it 27, and *Caption Contest!* just after it 28: every chapter after the first special was numbered past the number
in its own title. Such a series is numbered **by the chapter titles** instead:

- each chapter gets the number its title starts with: *24. The Other Side* is Ch. 24;
- each special stays in the list, just after the chapter before it: *Caption Contest!* is Ch. 24.01, a second
  special there 24.02. A special never takes or shifts a chapter's number.

**How it is noticed.** Each source's list is judged on its own: at least 12 posts with a number each, counted one
post at a time, most titles starting with a chapter number, at least one special, and chapters the source numbers
ahead of their titles. A number in a special's title that is out of step with the chapters, such as *100
Subscribers!* or *2023 Recap*, does not make it a chapter. Tapas's own *Show episode number in chapter name*
(`27 - 24. The Other Side`) and the 🔒 on a locked episode are read past. Nothing is stored: a post's number comes
from the posts before it, so a new post never moves an earlier one. Deleting a special moves a second special after
the same chapter from 24.02 to 24.01, and a creator who changes the number in a title moves that chapter. Titles that
start counting again each season do not fit this reading (a later season's chapters would read as specials): keep
the source's numbers for such a series.

**Adding, reviewing, undoing** work as for posting order above. A series you add is numbered this way at once, and
the add dialog says *Numbered by the chapter titles* and why: *Tapas counts its specials as chapters, so its chapter
numbers run ahead of their titles (it numbers “24. The Other Side” 27).* **Keep the source's numbers** adds it the old
way. A series already in your library is never renamed on its own: its page says *Chapter numbers need a review*,
nothing new downloads for it, and **Review renumbering** opens the plan, *Number by the chapter titles*, for an admin
to confirm. Files are renamed in place, as above. Afterwards the notice reads *Numbered by the chapter titles*, with
**Use the source's numbers** to undo it.

**Other sources keep working.** Unlike posting order, the numbers in the titles are the creator's, and other sites
use them too, so a series numbered this way still follows other sources, fills gaps and borrows names from them. A
second source that counts its specials the same way is read by its titles as well, for new chapters and for *Find
missing chapters*, unless the series keeps its main source's own counted numbers. Chapters already downloaded from
such a source keep their numbers; **Replace from another source…** swaps in the right copy where one holds a different
chapter.

### Filtering the chapter list

**Filter**, the chip beside *Oldest/Newest*, opens *Filter chapters*: under *Translated by*, **All** and one
chip per scanlation group, which narrows the list to that group — chapters on the server by the group
written on them, grey rows by the groups that released them — and the **Show chapters not on the server
yet** switch from the previous section. The chip shows a small number for how many of the two are on, and a
line under the header says *{n} of {m} chapters match*. Select mode works on the filtered rows, so
"everything one group released that is not here" is that filter, *Select*, *Fetch*. The group filter is not
remembered between visits; the switch is, per device.

### Selecting chapters

**Select all** in the selection toolbar picks every chapter matching the current filter, across chapter pages,
including grey rows when they are shown. Press **Clear selection** to undo the selection. Selecting alone does not
download, mark, hide or remove anything; choose an action afterward.

**Select**, beside *Mark all read*, turns the chapter list into a pick list: tap rows to tick them (a grey
row too), and the bar at the bottom shows what can be done with the selection. **Done** leaves the mode.

- **Mark read** / **Mark unread** — the same as on a single row, for every ticked chapter, grey rows
  included since v0.43.0 (see *Marking chapters you don't have as read*); with only grey rows ticked the two
  are still live. Marking a backlog read this way does not count towards streaks, as on the Library page.
- **Save offline** — saves the ticked chapters to this device, skipping any already saved and any the
  server has deleted.
- **Fetch** — for grey rows, downloads them to the server now. Anyone who may download (the same permission
  as *Find missing chapters*) can. A manual fetch takes the best copy the sources offer today rather than
  waiting out the patience window, and it retries a chapter that had failed three times; it never takes a
  blocked group's copy. *Fetch* on a single copy in the chapter's sheet (see *The chapter sheet*) is the one
  manual fetch that does take a blocked copy.
- **Fetch again** and **Remove *n* chapters** — admins only, for chapters Uchiyomi downloaded itself. See
  the next section. With nothing ticked the bar says so, and links to **Remove the whole series** — the series'
  own *Remove from library*, which this bar is not.
- **Hide *n* chapters** — admins only, for ticked chapters and grey rows alike: their numbers are hidden from the
  series for everyone, and nothing is deleted. See *Hiding a chapter that is not part of the series*.

The bar is up from the moment you tap Select. The selection is cleared when you leave the page or flip the sort
order.

An admin's chapter menu (⋯) also has **Copy file path**: the chapter's file, in full, on the server. The series'
folder is in *Edit details* (**Folder on the server**), with a Copy beside each path. Since v0.62.0 it has **Fetch
again** and **Delete from server** too, for that one chapter, on a chapter Uchiyomi downloaded: each asks first, as
the bar's do (next section). And **Hide chapter *N***, on a chapter row and on a grey row alike (below).

### Deleting a chapter from the server and fetching it again

An admin can free the space a chapter takes without losing the record of it. **Remove** in the select bar, or
**Delete from server** in one chapter's ⋯, confirmed with **Delete from server**, removes the file and keeps
everything else: the chapter row, marked
*Deleted from the server*, everyone's reading progress on it, and every count — the series' unread number does
not move, and nothing is pushed to AniList. (Where the chapter list is a grid, on a wide screen, the mark says just
*Deleted* — or *No file* for *File no longer on disk* — and the whole sentence shows when you point at the row;
since v0.55.7 the mark is never cut off.) If the chapter was the one the series' cover came from, the cover
moves to the lowest chapter that still has a file. It is the same tombstone the scheduled cleanup in section 8
leaves, and it has the same two rules: **only a chapter downloaded by Uchiyomi** — one in its own downloads
folder — is ever deleted, and **a chapter anyone has bookmarked is kept**, because the bookmark names a page
inside the file. A chapter in a library you assembled, or one with a bookmark on it, is skipped, and the toast
says how many were and why (*3 skipped: not downloaded by Uchiyomi*, *1 skipped: bookmarked by a reader*); a
delete that deleted nothing says so in red rather than reporting *0 deleted* as a success. A deleted chapter
is not fetched back by the updater; the tombstone is what tells it the chapter is accounted for. When a chosen
chapter isn't listed by any source the series follows, the confirmation warns that once deleted, it can't be fetched
again.

**Fetch again** is the replace that the translation rules deliberately never do on their own: it downloads
the copy those rules choose *now* — the group you ranked since, from whichever followed source carries it —
onto the same chapter row, so where everyone was in it is kept. Because it is a different group's copy, it
may have a different page count, and a reader partway through lands on the same page number in a different
scan. The old file is kept aside until the new one has landed; if the download fails, the old file is put
back and the chapter is exactly as it was. Like a manual fetch, this ignores patience and the retry cap but
never the blocklist.

Both ask you to confirm, and both are written to the activity log.

### Hiding a chapter that is not part of the series

A source sometimes lists a chapter that is not part of the work at all — a *0.5* from an unrelated title, a number a
wrong match brought in — and nothing on the source's side takes it away: the grey row stays, every sweep tries to fetch
it, and Health counts the hole around it. Since v0.76.0 an admin can hide that number from the series (an idea from
@Squeaks72, #240): **Hide chapter *N*** in a chapter's or a grey row's **⋯**, or **Hide *n* chapters** in the select bar,
confirmed once.

A hidden chapter is gone for **everyone**: from the chapter list and its grey rows, the reader's next and previous,
*Continue*, the unread counts and badges, Updates, history, OPDS and the Komga-compatible API Mihon reads, and from what
the trackers are told. Health neither counts it as a gap nor as an impossible number, and **it is never downloaded**:
not by the sweep, *Check for new chapters*, *Fetch newest*, the slow archive or *Find missing chapters* — a download
already waiting when you hid it stops before it asks the source. **Nothing is deleted**: the file stays on the server,
its row and everyone's reading progress stay as they were, and neither the read-chapter cleanup nor *Fix everything*
deletes it. A file holding several chapters (*Chapters 1–7*) cannot be hidden by one number.

**More → Chapters → Show hidden chapters (*n*)**, shown while anything is hidden, lists each number with what it is
(a copy on the server, a number a source lists, or one nothing holds any more), with **Restore** for each and **Restore
all**. A restored chapter is back on every surface at once, and the next sweep fetches it if it is missing. Merging two
series keeps what was hidden in either, and renumbering a series by posting order moves a hidden number with its
post. To get rid of a chapter's file as well, *Delete from server* is still the way.

### Chapters in another language

Since v0.62.0 an admin sees, above the chapter list, the chapters on the server that are in another language than
the series' — a few Spanish chapters in an English series, which a source in another language, or MangaDex's English
source before v0.62.0 (section 7), could bring: *3 chapters here are in Spanish* · *The series is in English, and each
of them has come out in English too.*, with **Fetch them again in English**. That is *Fetch again* for those chapters:
each file is replaced on its own row by the copy in the series' language, so everyone's place is kept, and the notice
goes once they have landed. It counts only a chapter a source has in the series' language, and only a file Uchiyomi
downloaded.

---

## 5. The reader

![Reader](shots/reader.webp)

Tap the middle of the page to raise the top bar, then tap the **series name** on it to jump to that series.
The back arrow beside it does something different on purpose: it returns you to wherever you opened the
chapter from, which is often Home rather than the series.

The centerpiece: a smooth **vertical webtoon scroll**. It auto-appends the next chapter as you near the end, so
you keep scrolling through a series without interruption.

- **Tap** the middle to show/hide the chrome (top bar + controls).
- **Pinch / double-tap** to zoom (width multiplier); with a mouse, **double-click**. A double-click only zooms: it
  never turns the page as well, however slow your computer's double-click setting is (since v0.47.1).
  On a touch screen the double-tap zooms from the middle of the screen, on the spot of the first tap; two quick taps on a
  page-turning edge are two page turns. In paged mode, a zoomed page is **dragged** to look around it (it does not turn
  the page), a press that stops a fling is not a tap, and crossing into another chapter shows its name for a moment.
  The controls stay up while you drag the page slider.
- **Themes:** AMOLED black, Paper (a light cream like printed manga paper: white becomes about #F0E8D8, black stays black), sepia, or gray, from the reader settings.
- **Cover colour at the edges:** a soft wash of the series' cover colour across the top and bottom of the screen,
  so a gold cover tints the edges gold. To read with plain black edges, switch **Cover colour at the edges** off in
  the reader's settings sheet or under Profile → Settings → Reading → More options (since v0.55.7,
  [#170](https://github.com/AngeloSha/uchiyomi/discussions/170)). It is one setting for every title, saved to your
  account. The top and bottom bars' dark shading now also runs past the screen edge, so no strip of page shows
  while they spring into place.
- **Per-series memory:** your zoom/theme choices are remembered per title.
- **Jump to a chapter:** the chapter button in the top bar opens the full list, at every screen size. On a
  desktop `[` / `]` step to the previous/next chapter as well.
- **Keyboard:** in paged mode **→** / **↓** / **Page Down** / **Space** turn to the next page and **←** / **↑** /
  **Page Up** to the previous one, one press per page, the same as tapping the edge of the page. In webtoon
  scroll, **Space** / **↓** and **↑** scroll by most of a screen. Since v0.61.0 every key can be rebound on a
  device, and a game controller works too (see *Reading comfort* below).
- **Jump to a page:** tap the page counter (`4/18`) in the bottom bar for a thumbnail grid of the chapter.
- **Desktop:** the page is centered with comfortable margins.

It remembers your scroll position, so closing and reopening drops you right back where you were.

**Right-to-left paged reading.** In paged mode, *Reading direction* (in the reader's settings sheet and under
Profile → Settings → Reading → More options) can lay the pages out right to left, the way manga is printed: the next page is
to the left, so you swipe right, tap the left edge or press ←. A double spread puts its first page on the
right, and the bottom bar mirrors with it — the page slider fills from the right, and the next-chapter button
moves to the left. The webtoon scroll is unaffected.

- **Series default** (the default) reads each series the way the series says it reads. Since v0.48.0 every
  series in the built-in library has a direction: the chapter's own `ComicInfo.xml` when it says
  `<Manga>YesAndRightToLeft</Manga>`, otherwise the source it follows (MangaDex knows each title's original
  language — Japanese reads right to left, Korean and Chinese as a long strip), otherwise AniList's country of
  origin. A series nothing speaks for reads left to right, as every series did before. An admin can see and
  correct it under the series' **Edit details → Reading direction**. When a right-to-left series is read left
  to right anyway, a double spread's two halves are swapped so the drawing still joins up.
- **Left to right** and **Right to left** override it for every series.

Choose it under **Profile → Settings → Reading → More options** for everything. Choosing it in the reader's sheet while a title is open
sets it for **that title only**, and the title keeps it when the profile changes — including *Series default*,
if that is what you picked for it. Changing anything else in the sheet (mode, theme, two-page spread) does not
fix the title's direction: it keeps following the profile. (Before v0.48.0 it did, so a title you had adjusted
kept reading left to right whatever the profile said; those accidental *Series default* pins are ignored now.
A *Left to right* or *Right to left* chosen for one title in those versions is kept.)

**The reader's right-click menu** — right-click a page (with a mouse; Shift + right-click is still the browser's own menu, for *Save
image as*, and so is holding a page on a touch screen) for what you want while reading: zoom, bookmark the page, jump to a
page, the next and previous chapter and the chapter list, single pages or double spreads, full screen, show or hide the
controls, the reader's settings, the series, and leaving the reader. While it is open the arrow keys and Enter move
through it and Esc closes it without leaving the reader. A right-click used to turn the page like a left click; it no
longer does.

**The reader's keyboard shortcuts** — press **?** in the reader, or use the keyboard button in the top bar (shown on a computer, not on
a phone), for the keys in force on this device: next and previous page, page left and right, next and previous chapter, full
screen and the rest, with any key you have rebound to something else shown as you bound it, and **Esc** to leave. **?** or **Esc**
closes the list; the keys themselves are changed under **Reader settings → Keys**.

**Reader defaults** — mode (webtoon scroll or paged), theme, fit, wide pages and repeated pages, and under **More
options** the reading direction, pages per view, joining split pages and cropping borders — live under **Profile →
Settings → Reading**, where each one saves as you change it and says *Saved* beside the row. The reader's own sheet
still changes them for the session you are in, and a series you have adjusted keeps its own memory, which wins over
the defaults. Brightness, the page gap, auto-scroll and the cover colour at the edges are set in the reader's own
sheet, while you look at a page (since v0.86.0). Offline downloads and new-chapter alerts are under **Profile →
Settings → This device**; the weekly goal is the ring at the top of your profile.

**A default per source.** A source is usually one format: a webtoon site wants the continuous vertical scroll,
a manga site wants paged right-to-left. At the bottom of the reader's settings sheet, **Use this reader for
everything from *Source*** saves the current mode, theme and two-page spread for every title from the source
the chapter came from, so one choice fixes that whole part of the library. The order is *your defaults <
the source's default < this series*: a title you have adjusted by hand still keeps its own settings. **Forget
the default for *Source*** removes it again. Like the per-series memory it is saved to your account, so it
follows you to your other devices. A downloaded chapter opened offline carries no source, so the button does
not appear there.

**A default per library.** An admin can give a whole library reading defaults, from **Admin → Libraries**, when
creating or editing it (**Reading defaults**: reading mode, pages per view and reading direction; each can be left
at *Use user default*), or from the reader itself: **Use these settings for every series in *Library*** (admins,
under **This library** in the sheet) saves the current mode, pages per view and direction as the library's, once you
confirm. They apply to every account, so the theme is not among them: sepia or true black stays each reader's own.
The order becomes *your defaults < the library's < the source's < this series*, so a source's default or a title
adjusted by hand still wins, and a library without defaults changes nothing. A chapter downloaded for offline reading
opens with the library's defaults this device last saw.

**Missing chapters** (since v0.74.0). When the chapter the reader moves on to skips numbers the series is missing (you
are on 43 and the next one here is 100), a short notice names them -- *Chapters 44–99 are missing here. This continues
at chapter 100.* -- as you reach the next chapter in the column or the track, or when you go to it with **Next
chapter** (the footer button, `]`, a controller or the right-click menu). What counts as missing is what Admin → Health
→ *Chapter gaps* counts: a file holding several chapters (`Batman 01-07`) holds all of them, a chapter deleted on purpose
(the read-chapter cleanup, *Delete files*) is not missing, and neither is a gap an admin chose to ignore there, or (since
v0.78.0) a run of numbers none of the series' sources lists (*Parts that sites number differently*, below). Nothing
is shown when the numbers run on, for a half chapter such as 10.5, or offline, where the reader cannot tell a missing
chapter from one that is not downloaded.

### Reading comfort

Since v0.61.0 the reader has a few more settings. **Every one of them is off, or exactly the old reader, until you
change it.** Four follow your account like the rest of the reader defaults (the reader's sheet and Profile →
Settings → Reading); the rest are marked **This device** in the sheet, because they belong to a screen and a hand,
not to you: an e-ink tablet wants E-ink, the phone beside it does not.

- **Pick the mode for each series** (account). The reader picks Webtoon or Paged for each title from what it is
  opening: pages that are long strips (a chapter stitched into a few very tall images, or pages at least twice as
  tall as wide) open as a webtoon whatever the series is; a manhwa or a webtoon does too, unless its pages are
  shaped like printed pages; a manga, a comic or a series that reads right to left opens page by page. When it
  cannot tell, your default stands. The sheet says what it picked and why (*Picked for this series: Webtoon ·
  long strips*). It never overrides a mode you chose: a series you have set, or a source default, keeps its own,
  and changing the theme of a title whose mode was picked does not freeze the pick into it -- only tapping
  **Mode** does. The series' type comes from the server, which now sends it to every account (an admin can correct
  it under **Edit details**).
- **Wide pages** (account): *Whole*, as before; *Split*, a double-page spread becomes its two halves, one after the
  other, in reading order (right half first on a right-to-left read); *Rotate*, the spread is turned on its side to
  fill the screen. Only on a screen held upright -- a spread fits a phone held sideways, or a computer's screen, as
  it is -- and never in two-page spread mode. The two halves are one page: the counter, your progress, OPDS and
  your trackers never see a half.
- **Crop page borders** (account): trims the blank white or black margins around scanned pages, measured from each
  page's own pixels in your browser (nothing is cut on the server, and downloaded chapters crop too). Page by page
  all four sides are trimmed, never more than 15 % a side, and a two-page spread keeps its gutter. In webtoon
  scroll only the sides are trimmed, by one amount for a whole chapter, so the strips still join.
- **Shift pairs by one page** (remembered for this title): in paged **Double spread** mode, pairs the first
  page with the second when the chapter starts with a story page rather than a cover. Wide pages still stand
  alone, pairs never cross chapter boundaries, and changing the setting keeps the page being read in view.
- **Join split double pages** (account, since v0.77.0; off until you turn it on): some sources serve a double-page
  spread as two ordinary pages, its right half and its left half. In paged mode the reader then shows the two as the
  spread -- one slide, the halves touching, laid out the way the picture runs whatever your reading direction -- in
  single page and in *Double spread* alike, and the page before a spread gets a slide of its own, so the pairs after it
  stay as they were drawn. The server finds such pairs by comparing the inner edge of each page with the next page's:
  only a pair whose picture runs across the seam, at the same size, with the same texture on both sides and no other
  page of the chapter fitting either edge as well, is joined, and webtoon strips never are. It looks in the background
  the first time someone with the setting on opens a chapter, so a chapter's spreads join a moment after it opens, and
  the answer is kept with the chapter (a replaced file is looked at again). On a screen held upright **Wide pages**
  applies to a joined spread as to one scanned in one piece: *Whole* shows it across the screen, *Split* shows its two
  pages one after the other, *Rotate* turns it on its side. The pages themselves are never changed: the counter, your
  progress, OPDS and your trackers still see two. A chapter downloaded after its spreads were found joins them offline.
- **Merging and splitting double pages by hand** (account, since v0.89.0; #262): the joining above is good, not perfect --
  it can join two pages that are not one picture, or miss two that are. In paged mode, **This page** under *Join split
  double pages* in the reader's settings (and the reader's right-click menu) offers what fits the page you are on:
  **Merge with the page on the left** or **on the right** (the sides of your screen, so on a right-to-left read the next
  page is the one on the left), **Show as two pages** for a pair the server joined, **Undo the merge** for one you
  joined, and **Join these two pages again** to give a pair you split back to the server's answer. In *Double spread*,
  two pages side by side offer **Merge these two pages**. A page is in one
  spread only, wide pages and the ends of a chapter offer nothing, and a merge you made shows even with *Join split
  double pages* off. It is saved for your account only -- nobody else's reader changes -- follows you to your other
  devices and into chapters you download, and the server looking at the chapter again leaves it alone; a chapter whose file is replaced by one with
  another page count starts afresh.
- **Page fit** (account, paged mode): **Whole page** keeps the complete page within the screen and remains the default. **Fit width** fills the slide width and lets you scroll vertically inside that page; swipe sideways or use the normal page keys to turn pages. Zoom, right-to-left order, cropped borders and split or rotated spreads keep working. This is separate from webtoon scroll's **Fit** choice.
  Space, ↓ and Page Down read down a tall page before they turn it (Shift+Space, ↑ and Page Up read up), and since
  v0.105.0 going back a page opens it at its foot, where you left it, rather than at its top
  ([#401](https://github.com/AngeloSha/uchiyomi/pull/401), @Forgitusername).
- **Column width** (this device, since v0.74.0): in webtoon scroll, narrows the column of pages to between 30 % and
  100 % of what *Fit width* or *Original* gives (steps of 5 %). A phone wants 100 %, a wide monitor a narrower strip. Like
  the other *this device* settings it is kept in this browser only, so your other screens are unaffected.
- **Colour filter** (this device): *Invert* (light pages turned dark, colours kept), *Grayscale* and *E-ink* (grey with
  more contrast, and every page turn jumps instead of sliding, which e-ink screens draw badly). It is laid over the
  pages only; the reader's own cards and buttons are unchanged, and the theme works as before.
- **Page turn animation** (this device; on until you turn it off): switch it off and every page turn, and every step down
  the column, jumps instead of sliding, whichever colour filter is on, so colour pages stay in colour. The E-ink filter
  jumps either way.
- **Fit pages to my screen** (this device, since v0.74.0; off until you turn it on): each page comes at the width it is
  drawn at instead of as scanned, so a phone is not sent a 4,000 px scan to show at 400. The width is the page's as you
  see it -- the column or the screen, your zoom, a wide page split in two or turned on its side, Crop page borders -- in
  your screen's pixels, rounded up to 720, 1,080, 1,440 or 2,000 px, and above that the page comes as scanned. Zooming in
  fetches a sharper copy, and zooming out keeps it. The copy is re-encoded at a high quality, and a page that is already
  that narrow, animated, or would not come out smaller is sent exactly as it is. Downloaded chapters are unaffected.
- **Tap zones** (this device): *Automatic* is the reader as it was -- the left and right thirds turn the page in
  paged mode, and a tap in webtoon scroll only shows the controls. *Edges* turns with the thirds in both modes (in
  webtoon scroll a step of most of a screen). *L shape* and *Kindle-style* are the layouts Mihon readers know: the
  top and the left go back, the bottom and the right go on, the middle shows the controls; in Kindle-style the top
  third shows the controls and a narrow left column goes back. *Off* turns nothing. Each choice shows its map.
- **Tap a page of a pair to see it alone** (this device, since v0.77.0; off until you turn it on): on a slide of two
  pages -- *Double spread*, or a joined spread -- a tap on one of them fills the screen with it, in place of what its
  tap zone would do. Turning toward the other page then shows that one, and turning on past it moves on as before. A
  small key at the bottom names the page and gives both back (so does **Z**). A tap on the black beside the pages still
  does what **Tap zones** says; with the setting off every tap does, the middle showing the controls as always.
- **Keys and controller** (this device): every action -- next and previous page, the page to the left or right,
  next and previous chapter, full screen, the controls, one page of a pair or both (**Z**, since v0.77.0: on two pages
  side by side it brings the first into frame, the arrows then step to the other, and **Z** again gives both back),
  leaving the reader -- takes the keys you give it: tap
  *Add a key* and press one; tap a key to take it off; a key already used elsewhere moves and says so. **Esc**
  always leaves the reader, or closes what is open over it, and **Tab** is never bound; keys held with Ctrl, Alt or
  Cmd stay the browser's. A **game controller** works as soon as you plug one in: the D-pad turns pages (← and → to the
  page on that side, like the arrow keys), A goes on and B back, the shoulder buttons change chapter, Start shows
  the controls, Y brings one page of a pair into frame, and a held D-pad keeps turning. Its buttons can be rebound the same way. Browsers offer controllers
  to secure pages only, so on a plain `http://` address on your home network the sheet says it cannot.

The webtoon scroll also got smoother: it keeps decoded only the images within a few screens of where you are
(a chapter of very tall strips used to hold nine of them, over a gigabyte, in memory), fetches the next pages ahead
quietly, and adds the next chapter six screens before the end. A double-tap zoom in the middle of a long strip
keeps your place in it, opening a title whose source default is Paged no longer starts on the wrong page, and
switching between Webtoon and Paged mid-chapter keeps the page you were on.

### Comments and reactions

The household can react to a chapter and talk about it (since v0.87.0). The reader runs one chapter into the next, so
a chapter's talk sits where the chapter ends:

- **Between two chapters**, in the webtoon scroll, the line before the next chapter shows who reacted, how many
  comments there are, and the six reactions. Tap a reaction to add yours, or tap the line with the faces to open the
  comments.
- **Reading page by page**, a small key sits at the foot of each chapter's last page while the controls are hidden.
- **The comments key** in the top bar opens the comments of the chapter on screen. Its number is how many comments
  that chapter has.
- **After the last chapter**, the end card has the same reactions and comments.
- **On the series page**, a chapter people talked about shows its top reactions and how many comments, and its **⋯**
  menu has **Comments**.

**Reactions** are ❤️ 😂 😭 😱 🔥 🤯, one each a chapter: tap yours again to take it back, or tap another to change it.
**Comments** are plain text, up to 2,000 characters. One written in the reader remembers the page you were on: tap
*p. 41* on it to go to that page. You can edit or delete your own comments, and an admin can remove anyone's (it is
recorded in the audit log).

- **Who sees it:** only members who can open the series, so library access and age limits apply. A face is someone
  who reacted or commented, never someone who only read the chapter, and looking at the comments records nothing.
- **Incognito reading:** while it is on you can read comments, but you can't post or react, since that would tell the
  household what you read.
- **Alerts:** a new comment sends a push notification to the members who already commented on that chapter, on
  devices where **New-chapter alerts** is on (Profile → Settings → This device). Nobody else is notified.
- **Turning it off** (since v0.90.0): **Profile → Settings → Reading → Comments and reactions**. Off hides the
  comments, the reactions and their counts everywhere for you, and you get no comment alerts, on every device you
  sign in on. It's yours alone: everyone else still sees the household's talk, including what you wrote before.
- On a server with only one account there is nobody to talk to, so none of this shows, the switch included. Uchiyomi
  Desktop doesn't have it either.

### Skipping the pages that are not the story

Most scanlated chapters open with the same credit page, and some carry an advert or a "read the rest at…"
splash. Uchiyomi finds them and folds them down to a line you scroll straight past.

How it decides is deliberately simple: a credit page is *the same image in every chapter of that series*, so
a page that turns up in three or more chapters of one series is treated as furniture. Story pages are never
the same picture twice. It only ever compares chapters within a single series.

- **Nothing disappears.** The page stays exactly where it is in the chapter, drawn as a thin band of itself
  with a label — so you can see what was set aside, and the chapter is never secretly shorter than it is.
- **Tap the band to open the page** in place, and tap **collapse** on it to fold it away again.
- The **page grid** (tap the page counter) lists every page, with folded ones dimmed and labelled.
- You can **mark a page as repeated by hand**, or **rescue one** it got wrong, from that grid. Either
  decision is permanent and beats the automatic rule in both directions — that is the escape hatch that makes
  this safe to leave on.
- **Repeated pages** in the reader settings has three settings: *Show all* leaves everything alone, *Collapse*
  is the default described above, and *Hide* takes the page out of the chapter altogether — in which case a
  small chip tells you it happened and puts it back for that chapter with one tap.
- Reading **page by page** rather than as a continuous scroll, there is no room for a band: a slide is one
  whole page. There, *Collapse* removes the page like *Hide* does, which is the win in that mode anyway —
  an unwanted page costs a swipe rather than a scroll.
- If more than a third of a chapter is about to be skipped, nothing is. That happens when the same file is
  filed under several chapter numbers, so every page really does repeat — the arithmetic is right and the
  answer is useless. A page you marked by hand is never subject to that limit.

Pages are fingerprinted by a background job, listed with the other library jobs under **Admin → Settings → Maintenance**. A
chapter that has not been processed yet simply skips nothing. One limit worth knowing: a chapter you
downloaded *before* its pages were fingerprinted keeps the flags it was saved with until you download it
again.

### Removing unwanted images and source GIF rules

An admin reading the server copy can open **Pages → Manage saved pages** to select unwanted images in a
downloaded chapter, preview the selection and confirm removal. **Skip** keeps the original image in the file;
**Remove** takes its bytes out of the CBZ and retains them in the server's page trash. Each image keeps its
original numbered slot, so story pages, bookmarks and reading progress never shift. Removed slots remain
labelled in Pages, with **Restore** while their original is retained.

Physical editing supports writable, complete local **CBZ** files only. CBR, PDF, EPUB, loose-image folders,
remote chapters and partial downloads still offer Skip. For safety the editor also refuses archives over
128 MiB compressed or decoded, archives with over 2,000 entries, and malformed entries. If the chapter was
replaced by another program or fetched again after the preview, refresh the preview; originals cannot be
restored onto a different archive. A copied CBZ can describe removed slots, but needs the original server's
page trash and journal to restore them.

**Keeping an original in trash still uses storage.** After checking the selection, an admin can permanently
delete retained originals, or clear unused retained images left after restoration. The confirmation explains
that this removes the server trash's undo copy. Another removed slot that still needs a shared original keeps
that image. There is no automatic purge or expiry. Separate backups and existing offline downloads keep
their own copies; clearing the server trash does not clear those.

The same panel can preview `.gif` images and enable a **GIF skip rule** for this series or its whole source.
Rules start disabled, apply to existing and future chapter reads, and never delete an image. A series rule
overrides its source rule, including an explicit **Disabled**; clearing the series rule returns to the source's
default. A rule follows the copy's recorded source identifier, so another source's version and chapters with
unknown provenance are left alone. Use the page grid's existing rescue control for any legitimate GIF:
that page's explicit rescue wins over the rule.

Saved offline chapters retain the images and flags they were downloaded with. Remove this device's saved
copy in Downloads and reopen the chapter online before editing the server copy or changing its rules;
download it again afterward to keep the updated version. Other devices' completed downloads are separate.

### Translated pages

Since v0.85.0. For a chapter in a language you don't read: a raw chapter the day it comes out, or an English chapter in
your own language. It is optional, and nothing changes until an admin turns it on.

**Turning it on (admin).** **Admin → Settings → Server → Translate pages → Download**. The download is the translation
engine: a reader for the text in the pages, a translation model and the fonts it writes with. It is about 18 GB on a
server with 28 GB of memory or more (the large model, which can also look at the page when its text is hard to read),
and about 2.4 GB elsewhere. The row says what it will take, in disk and in memory, before you press it. It goes in
`TRANSLATE_DIR` (see [CONFIGURATION](CONFIGURATION.md#translated-pages): on a small system disk, point it at a big one).
Then turn **Translate pages** on. **Remove the translation engine** deletes it again.

**Reading.** In the reader's settings, turn on **Translate pages** for the series you are reading; it is remembered for
that series. Pages are translated into your language (the one Uchiyomi is in for you), one at a time, from the page you
are on. A page shows translated once it is done, and as it was until then, so you can start reading straight away.
While it works, the top bar says *Translating… 12/40*. The next chapter follows when this one is done.

**Translating ahead.** You can have chapters translated before you open them, so they read translated from the first
page. On the series page, a chapter's **⋯** menu has **Translate ahead**; **Select** has **Translate** for the chapters
you pick (up to 25 at a time); and **More → Translate next unread chapters** asks how many (1, 3, 5 or 10) of the unread
chapters after the last one you read. The server translates them in the background, one page at a time and only after
whatever anyone is reading at that moment, so it never slows a reader down. Pages already translated are not done again.
A band above the chapter list says *Translating 3 chapters ahead* with the pages done so far, and **Cancel** stops the
ones you asked for (an admin can stop anyone's); the page being translated when you press it is finished and kept. At
most 60 chapters wait on a server at once. Asking also turns **Translate pages** on for the series, so the chapters open
translated. Nothing is ever translated ahead unless someone asks, and a server restart forgets what was still waiting
(what was translated stays).

**Text outside speech bubbles.** Under **Translate pages** in the reader's settings, **Also translate text outside speech
bubbles** (off by default, remembered per series) is for artbooks, captions, title pages and tables of contents. By
default the server keeps only text it reads with confidence, tells the translator that page numbers and stray marks are
noise, and leaves a few characters outside a bubble as drawn, because they are usually a sound effect. That also drops
an artbook's short caption or a character's name, a contents page, and now and then a short bubble whose outline is
broken or open at the panel's edge. With the option on, fainter text is read too, titles, captions and contents pages
are translated (their numbers kept), and short text outside bubbles is replaced as well, sound effects included. Pages
are translated again in this mode and kept apart from the default translations, so switching back costs nothing. The
*Translate next unread chapters* dialog has the same choice.

**How it works.** The server reads the text of each speech bubble, then translates the page's bubbles together, told the
lines before them and the names it has met in the series, so a character keeps one name. It writes each translation
into its bubble, in the bubble's own shape and colour. Sound effects drawn on the art are left as they are. A page is
translated once per language and kept, so reading it again costs nothing.

**What to expect.**

- **Speed.** On a 6-core CPU with no graphics card: about 15–20 seconds a page for Japanese and Chinese (a 10-page
  chapter took 3½ minutes). A page whose text is hard to read (most Korean pages) takes up to a minute, because the
  model then looks at the page itself. The first page waits for the model to load, up to a minute or two from a hard
  disk; the first pages of a chapter are ready long before the last.
- **The server's resources.** While it translates, the engine takes the memory the row showed and half the CPU, at low
  priority, so reading and downloads stay quick. It stops after 10 minutes without a page.
- **Quality.** It is a machine translation of machine-read text: names, jokes and stylised lettering sometimes come out
  wrong.
- **Privacy.** Pages, text and names never leave your server. Only the download comes from the internet (GitHub and
  Hugging Face).
- Not in Uchiyomi Desktop yet. Chapters downloaded for offline reading show the original pages.

---

## 6. Discover & add new series

![Discover](shots/discover.webp)

**Discover** is how you add new series to your library.

- **For you** is a personal reading hub. The hero mixes manga, manhwa and manhua; recommendations explain which recent
  read or connected tracker suggested them. Genre and completion filters and themed collections use known catalog
  metadata only. A completed work does not promise every chapter is available from a source.
- **Preview a title** for its synopsis and known metadata before choosing **Find a source**. Chapter samples and source
  selection use the existing preview reader and add dialog. Browsing does not start a source search for every card.
- **Save for later** keeps a title in your personal Discover list across devices, without adding it to your library or
  downloading chapters. **Not interested** hides it from your recommendations and trending picks; undo it or reset hidden
  picks without losing saved titles. These choices belong to your account and follow its age and 18+ settings.
- **Surprise me** opens a permitted title from the current filtered picks. It does not make an extra online request.
- **Sources** keeps the Newest/Popular wall, source picker, progressive results and cross-source search. Discover remembers
  the last tab you chose. Searching from a series link still opens the source results directly.
- The hero keeps **Pause** and phone swipe controls. Reduced motion keeps the art still, and loading placeholders reserve
  space so late answers do not shift content under your finger.
- A Discover link with `?q=` opens on that search: `/discover/?q=solo%20leveling`. The series page's Related row
  uses it for a work you don't have.
- **Newest / Popular:** the wall under the heading is what your sources published most recently, or what is
  popular on them, and the heading says which (*Newest from your sources*, *Popular on your sources*). Next to
  the toggle sits one chip — three favicons, **All sources**, *{n} sources*, and *{n} with issues* in amber
  when a source is rate-limited or blocked — which opens a **Sources** sheet: one row per source with its
  favicon, a health dot, the server's note (or *Could not be reached right now.* when it gave none), and
  *back in ~12 min* while a cooldown lasts. The chip's number is every source that can answer the listing
  you are on and is switched on — *Popular* counts only the sources that have a popular listing (since v0.59.0 also
  one with no newest listing) — and since v0.58.0 the wall asks every one of them, the ones your library reads from
  first, a few at a time; the sheet's footer says *Asking every source · tap one to browse it alone*. While some
  have not answered, a **Still loading** card at the end of the wall names them. A source that is only slow keeps
  its place in that order (since v0.59.0); one whose listing keeps coming back empty is asked last. Tap a row to
  browse that source alone; the chip
  then shows its favicon and name, and its × goes back to all of them. Flipping *Newest*/*Popular* keeps it chosen
  when it has that listing. A source that leaves the list (turning **Show 18+** off hides the adult ones) is let go,
  and its covers leave the wall and its *{done} of {total} sources* count; turning it back on brings its covers and its
  count back, but not the choice. Browsing a source that is in a
  cooldown shows its reason and *back in ~12 min* in place of an empty wall, not *Nothing new from these
  sources right now*. The (i) in the sheet's header is the same five-line explainer as on the series page.
- **Search:** type a title once and Uchiyomi searches **all your sources at the same time**. Results are
  de-duplicated into one card per title (its corner shows the icons of up to three sources that carry it, and *+N*
  for the rest), and anything you already own is marked **✓ In library**, and tapping it opens that series in your
  library. The wall does the same: a title several of your sources publish is one card with the same icons, and
  tapping it lets you pick the source. The first useful results appear without waiting for the slowest source (within
  about six seconds); source rows show *Searching…*, empty, failed, disabled or cooling-down states while
  the rest arrive. Repeating the same search continues the in-flight work and a recent term opens from the
  five-minute cache. Results are still filtered for the signed-in account, including its age limit.
  Results come in each source's own relevance order, so the *Newest*/*Popular* toggle is hidden while they are up;
  the × in the search box, or searching with the box empty, goes back to browsing and brings it back.
  With one source chosen in the chip, a search asks **only that source** and the chip stays on screen while
  the results are up, so you can see the search is narrowed and clear it with its × (which searches every
  source again).
  A search on one source (the one chosen, or the only one you have) **keeps going as you scroll** (since v0.96.0,
  [#331](https://github.com/AngeloSha/uchiyomi/issues/331)): a site answers its search a page at a time (BatCave ten
  at a time, 209 for *Star Trek*), and the next page loads as you near the end of the wall, up to 30 pages. Every
  extension's search does this; a built-in source's search is its first page. With **Hide 18+** or **18+ only**
  chosen, the search stays on its first page. A search across every source shows each source's first page.
- **One card per series, nothing you have (v0.56.0):**
  - A series several sources carry is one card under any of the names they give it. The card's corner shows each
    source's icon (MangaDex once, whatever its languages).
  - Uchiyomi learns which names belong together by asking AniList, then MangaDex, then MangaUpdates once per name, in
    the background. It also uses every name your library knows a series by, and the other names a source's own page
    lists. A card can fold into another within a minute or so of the wall appearing, as answers come in.
  - *Newest*, *Popular* and *Trending* leave out everything your library already holds, in any language. That covers
    a series held under another name, followed on another source, or linked to the same AniList entry. Search still
    shows those, marked **✓ In library**.
  - Admin → Settings → Series & chapters → *Match Discover titles online* switches the lookups off; cards then fold by their names alone.
- **Hide 18+ and 18+ only** (since v0.55.4, [#158](https://github.com/AngeloSha/uchiyomi/discussions/158)): with
  **Show 18+** on, three chips under *Results across your sources* — **All**, **Hide 18+**, **18+ only** — filter the
  results by what is known of each. A result is 18+ when its provider is rated *Adult only* (**Admin → Sources** → the source → **Age rating**),
  when MangaDex rates the title erotica, or when it carries one of the 18+ filter's genres, and such a card wears a small
  **18+** mark; a MangaDex title rated safe or suggestive is not, nor one whose genres the filter's list does not name.
  A site whose extension calls itself 18+ makes a title 18+ only when no other site carries it (since v0.55.5): the
  flag covers a whole site, and general sites such as AllManga carry it for the few adult titles they host. Most
  extensions say nothing about a title in a search: their results stay under *All* and *Hide 18+* and are left out of
  *18+ only*. The choice holds for every search until you leave the
  page. With **Show 18+** off the search shows no 18+ results at all and the chips are not offered, and an account
  whose age limit is below 18 gets the same, whatever it asks for.
- **Add:** tap a card and pick which source to add it from — each with its favicon, the first marked *most
  used* (skipped when only one has it). The dialog then opens with *From {source} · Change*. Choose
  **Chapters to fetch now** (All, First N, Latest N, or **Nothing yet — pick chapters later**), toggle
  **auto-update**, and add it. With All, First N or Latest N it fetches the first selected chapter
  immediately so the series shows up right away, then takes the rest in the background (with a progress bar,
  *Fetching {n} chapters*). With **Latest N**, auto-update only fetches chapters newer than the ones you
  took; the older ones sit under an expandable line on the series page until you ask for them.
- **Nothing yet — pick chapters later** adds the series with no chapters at all: the listing and the cover
  are written, and a floor is set just above the newest chapter the source lists, so auto-update follows new
  releases only and everything that existed when you added it sits under the series page's *older chapters*
  line, with **Show** and **Fetch all** to take them when you want them. The add counts as the series'
  first check — it has just asked the source — so the series page opens on *{n} chapters listed · none
  fetched yet* and the *Sources* row carries the count and the time, not *not checked yet* until the next
  sweep. The dialog says *Added — new chapters will be fetched as they come out*. It is the only choice for
  a title the source lists no chapters for yet; such a series gets no floor, and every chapter that appears
  is fetched. Adding a title this way that you had deleted from the library earlier puts the same series
  back, with everyone's history on it, as re-adding one with chapters always has.
- **Archive the rest slowly** (since v0.49.0): with *First N*, *Latest N* or *Nothing yet*, a switch under
  *Chapters to fetch now* hands what the pick leaves to the slow archive, which fetches it a chapter at a time over
  nights or days (section 4, *Fetching a whole series slowly*). Its line says how many, in which order and about
  how long — *300 more chapters come in slowly in the background. Oldest first. About 3 days at the current pace.*
  (*older chapters … Newest first* with *Latest N*). It is off until you switch it on, and not there for *All*,
  which leaves nothing over. The chapters you picked come first; the archive starts on the rest once they are in,
  and the done step says *The rest comes in slowly in the background. Library → Downloads shows how far it has
  got.*
- **Before you add:** under the chapter count, the add dialog shows *Translated by* — the five busiest
  groups for the title, with how many chapters each released and a twelve-week activity strip (or, with
  nothing in those weeks, the same sentence as the series page: *quiet — no release in {n} days* when the
  cadence rule calls the group quiet, otherwise *last release {ago}*) — and *{n} chapters have more than one
  version*, from the chapter list it already fetched to count them. Sources that name no groups show nothing
  there. Admins get **Prefer** and **Block** on each of those rows, as under *Translated by* on the series page:
  preferred groups rank in the order you tap them (*#1*, *#2*…), tapping again drops one, and preferring a
  blocked group unblocks it. They become the series' own group preferences, so the first download already
  takes the preferred group's copies and never a blocked one, and auto-update keeps following them. Change
  them later in *Sources & translations*. Picking another source with **Change** starts over, since it lists
  its own groups.
- **Unnumbered galleries:** an extension may list a gallery as one chapter without a chapter number. It is
  treated as chapter 1; a single entry numbered 0 stays chapter 0. If an NSFW extension lists two or more parts
  and none of them has a number — or every one carries the number 0 — they are added numbered from 1 in posting
  order, oldest first when the dates establish the direction, as a posting-ordered series (section 4, *Chapter
  numbering*): the numbers are stored, so a part the source later deletes leaves a hole instead of renumbering
  the chapters after it. A single entry is never treated so: it is as likely to be a prologue, and the series'
  real chapter 1 would then be stored as 2. A gallery already in your library keeps the numbers its files have
  (an all-zero gallery stays at chapter 0, and nothing is downloaded again); renumbering it is an admin's choice,
  as for any series (section 4, *Chapter numbering*). Lists with numbered chapters and multi-part non-NSFW lists
  keep their existing handling, and the add dialog says how many listed entries it is leaving out (*3 entries with
  no chapter number will not be added*).
- **Numbered by posting order** (since v0.49.0): when the source gives many different posts one chapter number — the
  Webtoons extension on a series posted in parts — a note under the chapter count says so, and why (*Webtoons gives
  many different posts the same chapter number (73 posts are all numbered 7).*), with the two readings side by side,
  *226 chapters by posting order · 13 by the source's own numbers*. The series is added numbered 1 to 226 in the
  order the posts came out (section 4, *Chapter numbering*); **Keep the source's numbers** adds it the old way, and
  the note's heading (*Keeping the source's own numbers*), the count, the range and the *First* / *Latest* choices
  follow the switch. On a weaker sign the note reads *Some posts share a chapter number* and the switch is **Number
  by posting order**. An admin also gets **Source settings**, the extension's own settings (section 7).
- **Numbered by the chapter titles** (since v0.103.1): when the source counts its specials as chapters (Tapas), the
  note says so and names the newest chapter it numbers ahead of its title. Each chapter is added at the number in
  its title, and each special just after the chapter before it (section 4, *Chapter numbering: when a source counts
  its specials as chapters*); **Keep the source's numbers** adds it the old way.
- **Read a chapter first** (since v0.47.0, from a pull request by @Squeaks72): under **Add to library**, this
  opens the title straight from the source without adding it. Pick a chapter from its list — one copy per
  number, the one an add would take, with its group and, when the source dates it, how long ago it came out.
  Scroll it, and step to the previous or next one; **Add to library** is
  there when you have decided, and Escape goes back a step without closing the dialog. Nothing is written: no
  series, no files, no reading progress. The server fetches each page for you, one at a time, so a site's
  pages never reach the browser directly. It is not offered to an account with an age limit — a preview reads
  a site before any library's rating applies — and a source that is switched off or asking us to wait says so.
- **Also check the other sources that carry this title** (admins only — following a source is an admin
  act, as it is on the series page, and a member's add goes through as if the switch were off; their done
  step says *Other sources: an admin can follow them from Sources & translations.*): when the dialog
  already holds the list of sources that carry the title — a Trending pick, which it searches your sources
  for; a search result; a wall card that several of your sources published, the one with several source icons
  in its corner — a switch under *auto-update* asks the server to check the others once the series' own listing is
  written, and follow those that pass: a source whose own title is this title and whose chapter list lines
  up with the main source's — at least 90% of the main source's numbers listed there and, unless the title
  is exact and the main source lists at least ten, at least 90% of its numbers listed here too — up to two
  per series (the rule in full is in section 4, *Following a second source*). The switch is remembered on
  this device. The done step shows the check as it runs — *Checking {n} sources — this can take a minute.
  You can close this; anything followed shows under Sources & translations.* — then one line per source,
  *Followed {name} — listed there as “{title}” · {pct} %* or *Not followed: {name} — numbering differs* (or
  *different title*, *could not be reached*, *lists too few chapters*, *not checked — it took too long*,
  *already following two*), and *Followed {n} of {m}*. Closing
  the dialog early loses nothing; the *Sources & translations* sheet shows each one as *followed for you*,
  with the × to undo it, and on Discover's strip of running fetches a *Nothing yet* add that asked for the
  other sources shows as *Checking other sources…*, then *Checked other sources* — never *Fetched* — and
  cannot be dismissed while the check runs. Should the check itself fail before any source was asked, every
  candidate reads *not checked* rather than the dialog going quiet. A wall card only one source had gives
  the dialog no list, so there is no switch —
  one dim line points at *Find missing chapters* on the series page — because searching every source again
  behind each add would be a load on the sites you read from; nothing new is searched either way, only the
  sources the dialog already found are asked. When the list held no other source the done step says
  *None of the other sources checked lists this title.* A series added numbered by posting order has no such
  switch, only the line *Other sources are not followed for a series numbered by posting order: their chapter
  numbers do not line up.*

**Adding a series back costs no downloads (since v0.42.0).** An add never fetches a chapter this server
already has. *Remove from library* keeps every file and every chapter row, so removing a series and adding
it again — which is this app's own advice when a title looks wrong — now fetches only what is genuinely
missing. Chapters count wherever they are: a read-only library Uchiyomi never downloaded counts, whatever
the files there are named. When nothing is left to fetch the dialog says *All {n} chapters are already in
your library* instead of starting a download, and the series still gets its source, its floor, its chapter
list and its cover. The one exception is a chapter you removed with **Delete from server** or **Delete
files**: that is fetched again, because asking for it is what an add is. Before this, re-adding a series
whose chapters sat in a read-only library downloaded the whole back catalogue a second time and then
listed every chapter twice.

**Open in library**, on the done step, opens the series the add actually landed on — the id the server
answered with, or the one that appears on the download's card as soon as its first chapter is scanned in.
It used to search for the title and open the first result, which on a library with two similarly named
series was a confident wrong answer.

If you try to add a title you already have from another source, Uchiyomi warns you and lets you add a
separate copy, **Open it** (the copy you already have), or cancel. A heads-up appears if you queue a lot of
chapters at once (sources can rate-limit heavy downloads), and since v0.49.0 it suggests fetching fewer now and
archiving the rest slowly.
Descriptions are shown as plain text: a source's HTML and markdown are stripped before you see them, on the
dialog and on the series page.

---

## 7. Sources: extensions, add-a-site and MangaDex

![Add sources: a site by its address, MangaDex's languages, the language of sites that do not say theirs, Import a list and source packs, over the extension catalogue](shots/admin-providers.webp)

**MangaDex works out of the box** (the official public API), with nothing to set up. Everything else you add
yourself, two ways, both under **Admin → Sources → Add sources** (`/admin/?tab=Sources`; **Admin** on the profile
rail, then **Sources**). Since v0.54.0 it is one tab for every source, where Providers and Extensions were two; their
old addresses, `?tab=Providers` and `?tab=Extensions`, lead there.

- **A site by its address** (below). Uchiyomi bundles generic **engines** for three common manga-site families
  (**Madara**, **MangaThemesia**, and **Manganato**), and most manga sites run one of them.
- **Mihon / Tachiyomi extensions**, from an extension repository you add
  ([below](#extensions-mihon--tachiyomi), step by step in [extensions.md](extensions.md#add-an-extension-repository--step-by-step)).

### Add a site — step by step

1. Go to **Admin → Sources** and open **Add sources**.
2. Under **Add a site by address**, leave the engine on **Auto-detect**. (The small (i) beside the heading says
   which sites it works for.)
3. Paste the site's **homepage URL**, the root only, e.g. `https://some-manga-site.com`. Not a deep link to a
   specific series or chapter.
4. Type a **Name** (any label you like; it's just what shows in your source list).
5. Click **Add**. Uchiyomi fetches the homepage, figures out the engine and the language the page says it is in,
   and the source goes live **instantly, no restart**: it is tested on the spot, with the checks it passed and failed
   listed under the form. It then appears under **Your sources** and is searchable from **Discover**.

**The site's language** (since v0.62.0). A site's sheet shows the language it is in under its address, and changes
it. It is read from the homepage when the site is added (`<html lang>`, else `og:locale`), with a picked engine too;
a page that says English is not taken at its word, since WordPress says *en-US* for any site left at its default, so
such a site, like one whose page says nothing, is in the language under *Sites that do not say their language*
(*The site doesn't say, so this is your default*). Series in another language never follow a site automatically and
never take its chapters, and changing its language re-picks the chapters of every series that uses it at once.

### Will a site work?

Uchiyomi can read a site if it runs one of the three bundled engines. You don't need to know which (Auto-detect
handles it), but here's how to recognize them by their URLs/layout:

| Engine | Tell-tale signs |
| --- | --- |
| **Madara** | A WordPress manga theme. Series pages look like `…/manga/<name>/`, chapters like `…/manga/<name>/chapter-12/`. Extremely common for manhwa/manhua. |
| **MangaThemesia** | Series at `…/manga/<name>/` or `…/series/<name>/`; the homepage is a grid of cover "cards"; the reader is one long vertical scroll. |
| **Manganato family** | Big general-manga catalogs; the search page lives at `…/search/story/<query>`. |

Not sure? Just paste the URL and add it. Worst case, Auto-detect replies that it can't tell, and then you pick an
engine manually from the dropdown, or conclude the site isn't supported (next box).

### After you add a source

Open **Discover**, tap the **All sources** chip and pick your new source to browse it alone (or use
**Find and add** on a trending card), search a title, and add it to your library (see
[section 6](#6-discover--add-new-series)). New sources also join the cross-source search there
automatically.

### Your sources

![Admin → Sources: the extension engine's strip, Needs attention with an extension update, and Your sources, one row per source](shots/admin-extensions.webp)

**Your sources** lists every source Uchiyomi has, of every kind — the built-in engines, MangaDex in each language
you have on, the sites you added, each language of each extension, and source packs — one row each: its kind beside
its name, and one line under it with its state, how many series use it and its language. The sources your series use
come first, the most used first, then the rest by name. The state is a word, amber
only when something is wrong: *Healthy*, *Rate-limited* (and when it tries again), *Blocked by the site*, *Failing
since 23 Sep* (and the step that fails), *Offline since 23 Sep* for a site that answers with its own "we are offline"
page, *Turned off*, *Hidden language*; *Failing* means a step failed its last Test or daily check, or three times in
a row in normal use, within the last week and while nothing has put the source in a cooldown. The sources you
switched off are folded away at the end, under **Switched off**. A row with one thing to do has its key (**Turn
on**, for a switched-off source that series still use); every row opens the source's sheet. An extension that
ships one source per language is one row per language: switch off the languages you do not read (in a source's
sheet, or for every extension at once with **Languages**) and they fold away. An extension that bundles many
sites in one language lists them by site instead: its sheet is headed by the extension,
counts its sources and languages, and its **Sources** list has a search box once it is longer than twelve.

**Needs attention**, above the list, appears only while something needs you, one row each:

- a source that is offline, failing or switched off and still the **main source** of some series, with how many,
  and how many of those already follow a working source: **Replace** ([below](#replace-a-source));
- the failing sources nothing uses, by name, with **Turn off all**, which asks first;
- an extension update, with **Update** (**Update all** for several).

**A source's sheet** holds everything about it: its state, **Details** (below), and its keys — **Replace** while it
cannot serve the series it is the main source of; **Test**, which asks for a search, a chapter list and a page list,
ignoring any cooldown, its key counting against the time limit (*Testing… 0:12 of up to 0:53*); **Clear block** in a
cooldown (if a site rate-limited you after heavy downloading); **Turn off** or **Turn on**, which asks first when
series use it (they get no new chapters from it until you turn it back on; nothing is deleted); and **Remove** for a
site you added, refused while it is still some series' main source (replace it first). **Used by 195 series ›**
opens the Library filtered to them. Then what its kind has: an extension's languages, settings, **Update** and
**Remove extension**; MangaDex's languages; a site's address, with **Update address**, and its **Language**; a
source pack's **Settings**, for the options the pack declares (a value saved there wins; **Reset** returns the field
to the pack's own environment or `.uchi.env`).

An extension's source in every language reads *All languages, mixed* (it read *Multiple languages*, and in
**Languages** *All languages*, which looked like a switch for all of them): it lists the chapters of every language
together, so a server that reads in some languages only switches it off — in **Languages**, or the source's own
switch. Since v0.62.0 Uchiyomi never follows one for a series by itself, keeps to the group of the chapters you
already have when a series does use one, and in Discover's search a card offers it last, so a title another source
carries in one language is added from that source.

**Test all**, beside the views, tests every source, one at a time, in the background: the line under it says how far
it has got (*Testing 7 of 40 · …*), and a check that was already running when you opened the tab is picked up. When
it ends it says what it found: *Checked 40 sources.*, with how many need attention and how many could not finish in
time. The same check runs by itself once a day; since v0.49.0 it notifies admins once per new or changed failure,
not every day, and the notification opens Health. **Languages**, beside it, hides languages in every extension at
once, and **Check for extension updates** asks the repositories again. **Reload sources**, under **Add sources →
Source packs**, re-scans after you drop a compiled source-plugin pack into `SOURCES_DIR`.

**What a source's sheet knows** (since v0.49.0, #115). A source is checked in four steps — **Search**,
**Chapter list**, **Page list** and **Images** (the daily check tries the first three; the Test button also loads the
first page's image, as a download would, since v0.108.0; images are otherwise seen when chapters download) — and
Uchiyomi keeps what each was last seen doing and who saw it: the Test button, the
daily check, or normal use. A source with a failing step (above) reads *Failing*, and its sheet's **Details** has a
line per step (✗ for the one that broke, when, and the engine's or site's own error, cut to two lines with the rest
on hover), and keeps them after a reload; a Test opens **Details** on its answer. One whose last check passed says so
in one line. A failed Test or daily check marks its step
failing at once; normal use does after three failures in a row at the same step. Only a later success at **that
same step** clears it: a downloaded chapter says nothing about a broken search. A test that ran out of time reads
*could not finish in time — not proof it is broken*, never *Failing*: raise `SOURCE_TEST_TIMEOUT_MS` (up to 120 s)
for a source that keeps doing that behind a slow Cloudflare check. A Test never changes a cooldown: a site that answers its image
with HTTP 429 is shown, not counted. Only failures that count now are drawn as failures: one failure in normal use, one
more than a week old, or a cooldown is history, not *Failing*. The same lines are on **Admin → Health** under *Source
health*.

### Replace a source

When a site goes offline or stops working for good, every series whose **main source** it is stops updating, and
since v0.54.0 **Replace** moves them all off it in one run. The dialog first says what will happen, in numbers the
server works out before anything moves:

1. *184 already follow a working source: it becomes their main source.* At once, with no search.
2. *The other 11 are searched for on your other sources.* One at a time, under their titles and other names, as
   *Find other sources* does: a match is taken only when its title and chapter numbers line up. Since v0.55.1 only a
   source that can update the series is asked — working, or only cooling down after asking Uchiyomi to slow down —
   so a series is never moved onto a source failing at its chapter or page lists or its images; with none to take
   it, it stays where it was and says so.
3. *Example Manga is turned off once nothing uses it.*

A series numbered by posting order keeps its main source, and the dialog says how many. **Turn it off when done**
(on by default) switches the source off at the end if nothing uses it any more. **Let me review each match first**
moves nothing: each series' match waits in the results, with **Make main** on it, and **Make all green main** for
every good match at once. **Start**, and the dialog becomes the run: how far it has got (*184 of 195 series · Now:
…*), three counts — *Moved*, *New source found*, *No replacement* — and each series as it lands, *Example Manga →
Sample Comics* or why not. **Stop** stops it; **Run in background** closes the dialog and the run goes on, on
**Library → Downloads** (*Server tasks*) and on Health's card, which open its results. One such run, Replace or *Find
other sources*, goes at a time. Health offers **Replace** too, as the key of a source row that series depend on, and
on *Series that can no longer update*.

One series at a time: a series' **Sources & translations** sheet offers **Make main** on each source it follows that
works. It asks first, in one line — *Make Sample Comics this series' main source? Example Manga is kept as a backup*
(or *…is dropped*, when the old one no longer works) — and a refusal says why: the series is numbered by posting
order, its chapters wait for a renumbering review, it is being checked right now, and so on.

**Adding or moving a source by hand** (admin). The automatic *Find other sources* needs at least three chapters to line
up, so a series with fewer can never be matched that way, which is the series that most needs a new source. Its
**Sources & translations** sheet has **Add more sources…**: a search over the sources (the series' title to start, its
other names one tap away, and *Choose* narrows which sources are searched), one row of results per source. Pick one and
the footer shows its cover, title and chapter count beside what the series lists now; then **Add as extra source** (it is
checked too) or **Move here** (it becomes the main source; *Keep the current main source as a backup* keeps the old one).
You are the judge of the chapters, so no chapter overlap is asked for. The title is still checked with the source: when
the source calls it something that is not the series' title or one of its other names, the sheet says what it calls it
and offers **Attach anyway**. The other rules stay (the series' language, posting-order numbering, a check running right
now, a waiting renumber, a source cooling down after errors, the follower limit for an extra source). A series with no
source takes the pick as its main. The **×** on the main source detaches it, after asking: the next source takes over, or
the series is left with none. Detaching keeps downloaded chapters and everyone's progress. A
series numbered by posting order keeps its main source.

#### Removing a source

The **×** beside a source offers **Remove source and keep downloads** as the default. This keeps its files,
chapter rows and everyone's reading progress. Removing the series' only source always keeps its downloads.

When a follower was attached by mistake, choose **Stop following and delete** to remove the chapters it downloaded
that no remaining source lists. The preview names how many chapters and readers are affected. This permanently
deletes those files, their rows (including old deletion markers), reading progress, bookmarks and offline records,
and read marks on chapter numbers unique to that source. The numbers become available for the real chapters again.
A chapter another followed source lists stays; **Fetch again** can replace it with the correct copy.

Cleanup asks every remaining source for a fresh, nonempty chapter list. An unavailable, cooling, empty or incomplete
source refuses deletion; you can still remove the source and keep downloads. If sources or eligible chapters change,
open a new preview before confirming. A download or another writer changing the series also refuses cleanup.

To clean up the current main source, first make its replacement main, keeping the old source as a follower; then
remove the old follower with cleanup. Plain main detach keeps all downloads and uses the usual promotion rules.

### MangaDex in other languages

Since v0.52.0 ([#123](https://github.com/AngeloSha/uchiyomi/issues/123)) MangaDex serves other languages than
English. Its languages are under **Admin → Sources → Add sources → MangaDex languages** (folded until you open it),
and in a MangaDex source's own sheet: English is always on, and each language you tap on becomes a source of its
own at once, a row of **Your sources**, *MangaDex (ES-419)* say, with its own Newest and
Popular in Discover and chapters in that language only. A series added from it is in that language, and a series you
already have can take it as another language edition (*Reading a series in two languages*, in section 4). Turning off
a language that series came from asks first: they keep their chapters, get no new ones until it is back, and Health
lists them under its frozen series with the switch named. All the languages share one rate limit: when MangaDex asks
Uchiyomi to slow down, every language waits.

Since v0.62.0 English MangaDex is English only: its search finds the titles that have English chapters, and a title
lists its English chapters. Before, a title with none fell back to another language's, so a series could fill with
Spanish chapters while it read as English. The upgrade moves each series that fallback filled to MangaDex in its own
language, and switches that language on, when the series is stated in that language and its chapters were; any other
series keeps English MangaDex. Each chapter the fallback fetched keeps its language on the server, so an English
series with Spanish chapters offers to fetch them again in English where they are out (*Chapters in another
language*, section 4).

In **Add sources**, **Sites that do not say their language** is the language Uchiyomi takes a source to be in
when it declares none — a site added by address whose page does not say (or says English) — English unless you
choose another. It matters for
the rule in *Following a second source* (section 4): a source is followed automatically only for a series in its
language.

### When a site won't work

If Auto-detect can't identify it *and* no manually-picked engine returns search results, the site runs an engine
Uchiyomi doesn't support out of the box, typically an **API-only** site or a **JavaScript-rendered (SPA)** one.
Those need a code-level adapter (a source plugin); the three bundled engines cover the large majority of manga
sites, but not every one.

> **Cloudflare:** many sites sit behind Cloudflare. The bundled FlareSolverr container (`uchiyomi-flaresolverr`;
> `yomi-flaresolverr` in the development stack) handles that automatically; just make sure it is running (it
> is, by default). The desktop app has its own Cloudflare helper instead, with nothing to run
> ([desktop guide](DESKTOP.md#cloudflare)).

---

### Extensions (Mihon / Tachiyomi)

Beyond the built-in engines, Uchiyomi can use the **Mihon / Tachiyomi extension ecosystem**, well over a
thousand of them. Uchiyomi ships none and has no repository built in, so the first step is yours:

1. Open **Admin → Sources → Add sources**. With no repository yet, its **Extensions** part opens on *Add an
   extension repository*.
2. Paste the address of an **extension repository** you trust — the same one you added in Mihon (Mihon: **More →
   Settings → Browse → Extension repos**), usually ending in `index.min.json`. A repository's *Add to Mihon* link
   works too. Press **Add**; it can take up to a minute.
3. **Added — {n} extensions from this repository.** Browse lists them, a page at a time: press **Install** on each
   one you want. Its sources switch on straight away, are listed under **Your sources** and are searchable from
   Discover immediately. Hide the languages you don't read — **Languages**, beside **Test all** on **Your sources**,
   for every extension at once, or the switches in a source's sheet.

![The extension catalogue in Add sources: its search and language, how many match and from how many repositories, and the first extensions with Update, Already installed and Install](shots/crop-repo-added.webp)

What to paste, what every message means, the 25-source limit and removing a repository:
**[Add an extension repository — step by step](extensions.md#add-an-extension-repository--step-by-step)**.
Adult extensions stay out of Browse until **Show 18+ extensions** is switched on. The engine they run in is part of the Docker install, a
second app on Unraid and CasaOS, and a one-time download in the desktop app
([what you need first](extensions.md#what-you-need-first-the-extension-engine)).

With no engine — turned off (`EXTENSION_ENGINE=0`), not set up, or not answering — **Admin → Sources** starts with a
setup card (since v0.49.0; until v0.54.0 it was the whole Extensions tab): it says which of the three it is, shows
the steps for your platform with each command ready to copy, and **Check again** asks the engine at once; the card
turns into the engine's strip by itself when it answers. The built-in engines, MangaDex and the sites you added are
listed under it and work meanwhile. Uchiyomi also keeps asking on its own, every 5 minutes, so an engine started
later needs no restart. With the engine there, the top of the tab is a slim strip of two cells (since v0.53.0): the
engine, *Ready* with its version and how many sources are on of the 25 that can be, and its *Cloudflare helper*,
*Connected*, or *Not connected* with **Connect** when the engine's own helper is off or points at `localhost` (Health's
*Extension engine* row offers the same **Connect**). **Turning it off**, behind the engine's **⋯**, has the steps to
switch it off safely (on a server; the desktop app has no switch).
Never delete the engine's data: it holds the link from every series you added through an extension to its source,
and Uchiyomi's nightly backup does not include it ([your engine's data](extensions.md#your-engines-data)).

**An extension's own settings** (since v0.49.0). The sheet of an extension's source in **Admin → Sources** (press its
row under **Your sources**, or the extension in **Add sources**) has the extension's languages, a switch each, and
under **Settings** (closed until you open it) the screen Mihon shows for it:
switches, lists, choices and text, exactly as the extension offers them, saved to the engine as you change them (a
text setting when you press **Save**). An extension that provides one source per language shows *Settings for* first,
one choice per language, since each keeps its own settings; it only picks whose settings you see. They apply to every series from that source. A setting the extension has switched off in its
version reads *Not available in this version of the extension*.

⚠️ **A setting that changes the source's chapter numbers** — the Webtoons extension's *Use sequential chapter
numbering* is the one [#116](https://github.com/AngeloSha/uchiyomi/issues/116) needed — says so in its own row,
before you touch it: changing it renumbers every series from that source that uses its numbers. When your library
has any, the sheet asks once more (*Renumber 3 series?*), and then each of them waits on its series page, with
nothing new downloading, until an admin reviews its renumbering (section 4, *Chapter numbering*): its files still
carry the old numbers. Series numbered by posting order are not affected. The numbering notice in the add dialog
and on the series page links an admin straight to the settings of the extension the series comes from (**Source
settings**), and so does its row under Health's *Chapter numbering*. The details are in
[extensions.md](extensions.md#an-extensions-own-settings).

**Signing in on a site: Open site** (since v0.91.0, [#314](https://github.com/AngeloSha/uchiyomi/issues/314)). Some sites
want you signed in, or a browser check passed, before an extension can read them: BatCave shows *Sign in to keep
reading* to anyone not signed in. In Mihon that is the **Open in WebView** button; in Uchiyomi it is **Open site** in the
same sheet. It opens the site in the extension engine's own browser, live and over the whole screen: click, scroll and
type as on the site (on a phone, a tap is a click and brings up the keyboard, a swipe scrolls, and **Keyboard** brings
the keyboard back), sign in, and press **Done**. The engine keeps the sign-in for that extension, and the sheet says
whether the source answers now. **Start over** opens the site's home page again.

**Open site is optional.** If an extension already searches and downloads normally, no visit or sign-in is
needed. A verification loop in this manual browser view does not by itself mean the extension is broken.
Use the view when you actually need to sign in or a blocked source asks you to complete a site check.

**Signing in with a link the site emails you** (since v0.94.0). A sign-in link signs in whichever browser opens it, so
opening it from your email signs in your own browser, not the engine's. Ask the site for the link inside **Open site**,
then copy the link from the email without opening it (long-press it on a phone, right-click it on a computer, and
**Copy link**), press **Open a link** at the top of Open site, paste it and press **Open**: it opens in the engine's
browser, which is now signed in. Press **Done**. Only links on the extension's own site open there; anything else is
refused, since the engine's browser sits inside your server's network.

- Admins only, one site at a time, and it closes itself after ten minutes without input (what you did is kept).
- A source you have done this for gets a quiet visit of its home page whenever it fails, at most once in half an hour,
  and Uchiyomi tries again. BatCave's check lasts a day, so this is what keeps it working. An extension that answers
  "Open in WebView…" gets the same visit.
- It needs the bundled extension engine, or your own Suwayomi from v2.4 on.

### The other direction: Uchiyomi *inside* Mihon or Tachimanga

If you would rather keep reading in Mihon (Android), a Tachiyomi fork, Tachimanga (iOS) or Suwayomi, there
are two ways to add your Uchiyomi library as a source there, and they differ in one thing: whether what you
read on the phone comes back.

**The Uchiyomi extension** — add the store URL from
[AngeloSha/uchiyomi-extension](https://github.com/AngeloSha/uchiyomi-extension) as an extension repo,
install **Uchiyomi**, and give it your server address and a **read**-scoped API token
(**Profile → Connections → API tokens → New token**; leave *Allow changes* unticked). Favourites come first under
*Popular*, recently updated under *Latest*, and search takes the same genre / status / read-state / library
filters as the web app. Its honest limit: **reading progress does not flow back to Uchiyomi** from there.
The Mihon family only lets a *tracker* built into the app report reads, so an extension cannot; what you
read in Mihon stays marked in Mihon. Needs Uchiyomi v0.29.0 or newer.

**The Komga extension, with the Komga tracker** (since v0.38.0) — Mihon's built-in **Komga tracker** binds
to the *Komga* extension and speaks a small set of Komga's endpoints, and Uchiyomi now answers
them. Mint a token with **read + write** (tick *Allow changes*; a read-only token browses and reads, but
nothing syncs in either direction: Mihon retries a failed push a few times with backoff, then gives up
quietly until the next chapter read), tick **Include 18+ content** on it if 18+ libraries and series should show
on the phone, then in Mihon install the **Komga** extension, set its **Address** to your
Uchiyomi URL exactly as you reach it (no trailing slash) and its **API key** to the token, and switch the
Komga tracker on under **Settings → Tracking** *before* adding series — a series added earlier has no link
and needs re-adding or a manual bind from its tracking sheet. Reading a chapter in Mihon then marks it read
here for that account, and chapters read here are marked read in Mihon on its next refresh. Two things to
know before you rely on it: the sync carries the highest chapter in the unbroken run from the start and only
ever moves forward — chapters 1, 2 and 4 read reads as *2*, and marking something unread on either side does
not travel — and Mihon stores each series under the exact address you typed, so changing the address later
orphans every entry. One Uchiyomi account per phone: the tracker rides on a cookie the extension leaves
behind, and two Komga instances on one phone against the same host fight over it. Prefer the **API key**
field over username/password: the key is sent on every request, so changing it moves the tracker with it,
whereas the extension only presents the password after a 401, so a changed password is not noticed while the
previous cookie is valid (up to 7 days) — revoke the old token instead. Reads synced from the phone
do not count towards streaks or Wrapped. Tachimanga's *enhanced tracking* is reported by a contributor to
work against this too; it was not tested here. The extension's **WebView** opens Uchiyomi itself: on the source, the
library; on a series, its series page; on a chapter, the reader at that chapter (since v0.90.0, #312; before, all three
opened the library). Sign in once inside the WebView. Current versions of the extension browse and search
with Komga 1.19's list API; Uchiyomi answers it since this release (#452). On an older server the source view
fails with *HTTP 404* while chapters you already added still open. A read state, tag or author filter on the
*Books* type shows *HTTP 400*: only the library filter narrows a chapter list here. The full list of what is and is not carried is in
[docs/extensions.md](extensions.md#komga-compatible-api).

## 8. The admin panel

Reachable from **Admin** at the foot of your profile's list, or directly at `/admin/` (admins only). It opens under
the server's hero — whether every check passes, the counts and **Scan library now**, in full above Overview and as a
band above the other pages — and then one list (since v0.88.0), grouped by what you are doing: **Overview** and
**Health**; **Library** (Libraries, Sources, Art); **People** (Members, Sessions, Activity); and **Settings** (Server,
Series & chapters, Downloads, Maintenance, Notifications). The tasks that were a tab of their own are on
**Maintenance**, under the nightly backup and repair, each with *Run now*. On a computer the list stays beside the page;
on a phone the hero and the list are the first screen, and a tap opens the page with a key back to the list.
Every page has an address — `/admin/?tab=health`, `/admin/?tab=maintenance` and so on — so a refresh, the Back
button, a bookmark or a language change keeps you where you were. Overview is plain `/admin/`. The same is true of the
profile: `/profile/?tab=general`, `/profile/?tab=connections`, `/profile/?tab=account`. Addresses from before still
work: `?tab=Tasks` opens Maintenance, `?tab=Settings` the first settings page, and `?tab=Providers` and
`?tab=Extensions` (one Sources page since v0.54.0) open Sources. A card can be named too,
`/admin/?tab=series&section=notice-chapters`: the page scrolls to it once it has loaded (that is how search's settings
land on theirs).

**Which version is running** (since v0.55.4, [#150](https://github.com/AngeloSha/uchiyomi/issues/150)) is the foot of
the admin list: *Uchiyomi v0.55.4 · up to date*, or *· update available (v0.55.5)*, which links to that release — on a
phone too, where the list is the first screen. Whether a newer one is out is
Health's **Version** check, the same answer: with **Check for updates** off, or GitHub not answering, the line says the
version alone. In the desktop app it is the app's own version.

**Overview:** what needs a look, each member's week, and the top 10 in your library.

![Members](shots/admin-members.webp)

### Health

**Admin → Health** audits your library and tells you what is wrong before you run into it: series with missing
chapters, chapters that downloaded as one or two images, the same title sitting in the library twice, chapter
numbers that can't be real, series waiting for a renumbering review, any source that is failing or blocked, and the
extension engine. Each check says what it found and what it cannot see. Hit **Re-check** to run them again. Since
v0.49.1 the page says the server's findings in your language, with dates and times in your own time zone.

A short chapter is not a finding when it is short on purpose: a half-chapter (*12.5*, usually an author's notice), and
a chapter whose title names a special — *Q&A Announcement!*, *Giveaway!*, *Author's Note*, *Bonus Illustration*, a
hiatus notice. Those are counted on the card (*2 specials left out*) instead of listed, and the nightly repair does
not hunt other sources for longer copies of them. The whole title has to say so, and its creator must not have
numbered it: *The Announcement*, *Bonus Round* and *82. Announcement* are episodes and are still checked, as is a
chapter whose title only says its number. (*Chapter 82: Q&A* can still be a special: sources write *Chapter 82* in
front of every post.)

Since v0.55.10 a chapter stitched into one or two long strips (its images together at least ten times as tall as they
are wide) is a whole chapter, not a short one: Health measures such a chapter's pages once, as the reader does, and
leaves it off the short-chapter card. A placeholder, an ad or a credits banner is still listed.

A series whose chapters are mostly one or two pages (at least 80% of five or more, such as a web comic posted as single
images) is judged by its own pattern: short is normal there, so none of its chapters is listed, new ones included, and
the card counts them instead (*40 chapters left out from series where short chapters are normal*). One short chapter in
a series of normal chapters is still a finding.

Since v0.41.0 every finding also carries the key that fixes it, and most of them fix themselves overnight
without you pressing anything. Since v0.48.3:

- **Fix everything** (since v0.55.0, where *Fix all issues* was), beside **Re-check**, is there whenever any card
  has a finding. It asks one question:
  - **Fix it for me** (the default) runs one background run that tries every remedy on every card: it replaces
    broken sources, fetches missing and broken chapters, finds new sources (installing extensions if it has to, and
    keeping only those that found something), merges duplicate series, deletes chapters saved twice or numbered
    impossibly, and applies the renumbering plans that are safe. Since v0.55.1 it tries extensions one at a time, with
    no limit of its own, until the series are found or its time is up — the next run carries on down the list — the
    ones your series' translation groups name first, then the most downloaded (the download counts its extension
    repository publishes on GitHub, read at most once a day; since v0.55.3 counted over the week after each release,
    when it is downloaded, so MangaDex or Mangakakalot comes before a webcomic rebuilt last week — every extension is
    still tried, the least downloaded last), then the most recently updated; an 18+ extension only
    for a series rated 18+, after the others. One that has none of the series is removed straight away, and is not
    tried for the same series again for a month. The end says it in one line: *Tried 14 extensions and kept Ember
    Pages*. A site that asked Uchiyomi to slow down is not broken (since v0.55.1): the run never replaces it, never
    moves a series onto a source that cannot update it, and leaves the chapters a rate limit holds back to clear by
    themselves. A source the extension source limit left out keeps its series too (it needs a slot, which the end lists
    under what needs you), while one the engine no longer offers is replaced like any broken source (since v0.55.1).
    With a backup Cloudflare solver (since v0.55.3) the solver needs you only when neither answers: with one of the two
    down, every request is still solved, and the end says which one under what clears by itself.
    Merges and deletes cannot be undone. While it
    runs you see its step (ten of them), a bar and what it is on, with **Stop** — it stops at the next safe point,
    never in the middle of a merge, a delete or a renumbering — and **Run in background**; the key then says
    *Fixing everything*, and so does its card under Library → Downloads → *Server tasks*. At the end it says how
    many things need you (with *Everything else is green* under it when nothing else is left), or **All green** when
    nothing does, then up to six lines of what it did (*Moved 184 series off Aqua Manga*, *Fetched 37 missing
    chapters*…). What a stopped run did not reach is never something that needs you: the next run continues it. Each thing that needs you has its one key — the page it is about, its
    card here, or Admin → Settings — what clears by itself says when, and the rest is under *Details*. **Run again**
    is offered only while something a run could still change is left.
  - **Let me choose** runs the safe repair *Fix all issues* used to run — failed chapters tried again now, longer
    copies for short chapters, gaps and the solver, the steps some finding offers — and leaves the rest to the
    cards. One run takes up to 20 short chapters and 5 series with gaps (the `REPAIR_SHORT_MAX` / `REPAIR_GAPS_MAX`
    defaults); what it did stays under the keys until the next press.
- **Open** goes to the chapter the finding is about: a short chapter opens in the reader; a gap or an impossible
  number opens the series with its list turned to that chapter and the row lit up (for a gap, the chapter just
  before it).
- **Ignore** stops a finding from warning you — it stays on its card, greyed, with *Stop ignoring*, and out of
  the check's verdict and the header's warning. It stays quiet while nothing new is part of it (a gap that
  shrinks stays ignored; a newly missing chapter brings it back), and an ignore whose finding has been gone for a
  week is forgotten. Short chapters use *It's fine* instead, which the nightly repair also respects. A header
  warning you dismissed stays dismissed when a check goes quiet; only a new problem, or a worse one, brings it back.

**What a key does, and whether it worked** (since v0.49.0). Before, you could not tell from this page what a
button would do, how long it would take or whether it had worked: a result was a three-second message pointing at
another tab.

- **Each card opens with what you can do there**: one line per kind of action its findings offer, saying what it
  does, *How it works* for the detail, and how long it takes — *Usually 40 sec · At most about 3 min of searching
  and waiting · plus at most 20 chapter downloads*. *Usually* is the middle of the last five runs of the same kind,
  so it appears once there have been some; *at most* adds up only the waits the code limits (page lists,
  listings, searches), and downloads are a count, because nothing limits how long one takes. Under the legend
  come the card's own actions: **Fix all** for the repair step the card is about (*Find longer copies*, *Fill
  gaps*, *Try every failed chapter again*, or **Reset** for *Reset the solver (3 sources)*), **Merge all** on
  duplicates, and **Scan now** on *Library scan* and *Downloads missing from the library*, which scans the
  library, says what it found (*Scan done: 38 series, 912 chapters*) and checks the page again. A scan can start
  once a minute. A big library on a slow disk can take minutes: the line follows it (*Folder 1,200 of 3,400*) until
  it ends (since v0.55.6), and a scan that fails says why.
- **Each finding has small keys and a status line that stays.** While it works: the step, what it is on and a
  ticking clock, with **Stop** on a repair. Then what it did and *Took 0:42*, or why it was refused (amber) or
  failed (red). It is still there after a reload, because it comes from the kept run rather than from a message.
  While the page checks the result it reads *Checking the result…*.
- **A row says beforehand what an action cannot do** — *Updates are paused for this series: Fill now fetches the
  missing chapters once.*, *This source is switched off: Retry now resets the count but does not ask it.*, or that
  the source is cooling down and when it can be asked again — and **what the last attempt found**, from what the
  repair stored: *No source has a longer copy*, *Followed {source}*, *No other source lists them*, *Failing since
  {date}* (which a Retry now no longer resets to today).
- **Chapters a site refused only for room are waiting, not failing** (v0.55.1). When every failing chapter of a source
  was refused with HTTP 429 (*too many requests*), *Chapters that would not download* lists that source greyed and
  says *2 chapters wait for a site that asked for a pause, and are tried again by themselves*; the card stays green
  for it. One chapter failing any other way keeps the source a finding.
- **Failed chapters follow the series** (v0.55.3). A chapter that failed on a source the series no longer uses — moved
  off it by **Replace**, **Make main** or Fix everything, unfollowed, or a source turned off — is filed under the
  series' main source and tried there again from the start, keeping when it first failed; its row reads *from a source
  the series no longer uses*, with why it failed there. While the main source asks for a pause, or downloads slowly
  after one, those chapters wait greyed like the ones it refused for room. Before, they stayed under the old source,
  which nothing asks any more, and every Fix everything listed them as chapters no source can download.
- **While any repair runs** — yours, another admin's, the nightly — a strip at the top of the page says what it is
  (*Repairing: Gap fill*), who started it, the step (*Step 2 of 4 · Filling gaps · Searching other sources*),
  what it is on, how long it has been going and usually takes, and the searches it has left, with **Stop**, which
  ends it between two targets. A card whose step is running has a small working mark in its header. A key that
  would start a repair waits while a chapter sweep or another repair runs, and says why.
- **The page checks itself again when a run ends**, not when it starts, and the header's warning follows by itself;
  so does a Test's or a scan's.
- **Recent repairs**, at the bottom, lists the last ten runs, nightly and pressed alike: what, who, when, how long,
  what it did, and anything it passed over and why (*Skipped: its folder is busy with another download. Try again
  when that finishes.*). The server keeps the newest 50 runs and every run of the last 90 days. A fix on one row
  no longer replaces the nightly's line under **Admin → Settings → Maintenance** (below), which links here instead.

**You don't have to go and look** (since v0.48.0). While the last report found something, **Admin** in an admin's
sidebar wears a warning mark — amber, or red for a problem — and the open sidebar names the worst check under it,
linking here. A one-line banner says the same once, on a phone too, with **Take a look** and **Not now**. *Not now*
lasts until a different check finds something (or one gets worse); a count moving inside the same check does
not bring it back. The server runs the checks by itself every six hours for this, and whenever the Health page
is opened; the mark only ever reads the stored result. Other accounts see none of it.

**Library scan** (since v0.48.0) lists any folder the library scan could not index, with the scanner's own
reason. The scan used to stop at such a folder — silently, and on every run — which left every folder after it
unindexed: downloaded chapters on disk that never appeared, and a *Fetch* that found the file already there
and did nothing (#109). Now it steps over that one folder, indexes everything else, and says which one it
skipped. Since v0.48.2 it also names what the scan could not look into at all — a folder it cannot read,
entries it cannot check — and says which filesystem each folder is on. If it says some folders *share a disk
id*, the install is on a filesystem that reports ids that way (Unraid's user shares do); they are all scanned,
and before v0.48.2 each of them was skipped.

**Downloads missing from the library** (since v0.48.2) compares every chapter file in the downloads folder with
the library and lists each one that is not in it, one line per folder, with the reason when the scan knows it
and an **Open** for the series when there is one. A chapter that landed after the last scan began is left for the
next scan, not counted as missing, and chapters of a series someone removed are only counted (Admin → Library
puts it back). A file of your own where the scan never reads chapters — straight in the downloads folder, or deeper than
`LIBRARY_MAX_DEPTH` — is listed dimmed and never turns the check red. It reads the disk and the database directly, so it holds even when the scan itself did not notice
what it left out. An add or a *Fetch* whose chapters land on disk but not in the library also ends as an error
on its card that says so.

**Disk space and folders** (since v0.72.0, after @Squeaks72's #253) says how much room the downloads disk has, and
turns red at the very floor the downloader stops at: below `MIN_FREE_GB` (10 GB unless you set it) no new download
starts, and before this the only sign was each download's error. It turns amber below the slow archive's own floor
(**Admin → Settings → Downloads → Slow archive**) while the archive has a series queued, because that is when it waits. It also
names a library or download folder that cannot be opened, or that is empty while the library still records
chapters in it — almost always a network share that is not mounted. Nothing is marked missing because of it, and
only the first entry of each folder is read: a look at a whole folder would wake every disk of an Unraid array
every few hours. **Verify chapter files** (Admin → Settings → Maintenance) is the thorough check once the share is back. Ignoring a
warning here does not silence a later problem: an ignore records how bad it was.

**Tracker sync** (since v0.72.0, @Squeaks72's card from #253) lists every member's tracker connection with
something wrong: a sign-in the tracker refused (it stays off until its owner signs in again), a sync that failed
with the tracker's own reason, and a sign-in that ended or ends within 14 days (within 30 days it is listed for
reference). Only the member can sign in again, under their own **Connections**; the card is there so you know to
tell them.

**Chapter files** (since v0.72.0, rebuilt from @Squeaks72's #252) lists, series by series, the chapter files the
nightly repair opened to count their pages and found no page in: empty, cut short by a download, damaged, or gone.
It reads only what that count stored, so it costs nothing to run, and a file that changes is counted again. **Fetch
again** on a row downloads a new copy of the files Uchiyomi downloaded itself, the way the series page's *Fetch
again* does: each old file is kept until its new copy lands, and put back if it does not. A file in a library you
built is yours to replace. Nothing on this card deletes a file, and Fix everything leaves it to you.

**By check / By series** (since v0.72.0, @Squeaks72's idea in #254), above the cards, turns the page around: one
card per series with everything Health found wrong with it — a gap, a short chapter, a file that cannot be read,
a source that cannot update it — each with the keys its own card has, the worst and busiest series first. Every
series is there, not just the fifty a card shows. **Open** goes to the series; **Remove from library** hides it
(no file is deleted, and everyone's progress is kept), and ticking several removes them together after a
confirmation that names them. Only the series on the screen can be ticked. A finding about no single series — a
source, a folder, the solver — and a duplicate pair stay in the By check view. Each device remembers the view.

**What fixes itself.** Once a day — **Admin → Settings → Maintenance → Repair the library nightly**,
on by default, and **Admin → Settings → Maintenance → Repair library** with a *Run now* — Uchiyomi does the six things that
are reversible or provable on their own, and three more only when you switch them on, in this order. Since v0.55.0,
**Every night**, just under that switch, chooses what runs: this **Safe repair** (the default), or a whole **Fix
everything**, which does what its key on Health does and can merge, delete and install extensions without asking.

* **clears stale Cloudflare state** when sources are blaming the solver and it answers: the remembered sessions,
  the "could not be solved" marks and those sources' cooldowns; and it forgets any cooldown that lapsed more than
  a day ago. No site is contacted;
* **counts the pages** of chapter files nobody has opened (2,000 a night), which is what makes the
  short-chapter check see them at all; since v0.72.0 a file it finds no page in is listed under *Chapter files*.
  A folder that looks unmounted is not counted at all — one that is not there, holds nothing, or where no chapter file
  the library knows is there (or more than nine in ten are missing) — and neither is a file the server may not read:
  they wait for a night they can be read, instead of being listed as broken once the share is back;
* **gives chapters that ran out of retries another chance** a week later, when the site has had time to
  calm down (100 a night);
* **replaces a one- or two-page chapter when another source has a longer copy** (20 a night; one copy from
  each of at most three sources the series follows, plus one search) — and when nothing longer exists,
  **marks it confirmed short**, but only when every one of those copies really answered *two pages*: a
  source that was silent, in a cooldown, left unasked by that cap of three, or that handed back an empty
  page list ends the proof, and the chapter is looked at again another night;
* **looks for a source that can fill a gap** (five series a night) and fetches what it finds;
* **swaps a chapter for your preferred group's copy** once that group has released it, if you switched it
  on under **Admin → Settings → Downloads → Scanlation groups** (see *Choosing a scanlation group*);
* **borrows chapter names** from another source for series whose own source names nothing, if you switched
  that on as well (below);
* **learns which way series read** (since v0.48.0) for the ones nothing has said about yet: it asks MangaDex
  for the original language of every series that follows it, then AniList for the country of origin of every
  series linked there — a few batch requests a night, at most 500 series each. It only ever writes the reading
  direction, never over one you set by hand;
* **fills in missing details** (since v0.73.0, from ideas by @Squeaks72), if you switch on **Admin → Settings → Library
  housekeeping → Fill in missing details**: a series with no description, genres or author of its own gets them from
  AniList — for series linked there, in English, in libraries that look AniList up, all in one request per fifty — or
  else from its own source or one it follows in its language, for up to 15 series a night that you keep updated (and
  a series with no chapters yet gets a cover). Only sources that are not switched off, failing or cooling down are
  asked. What it fills in never replaces anything: a series' own details win the moment a scan brings them, and so does
  anything you set in **Edit details**; the 18+ filter judges the genres it adds like any others. A series it could
  not describe is asked again after a month, and following a source by hand asks at once. Switching it off takes back
  everything it filled in. In a library that uses ComicVine instead of AniList (below, under *Libraries*), the
  description comes from the series' ComicVine volume.

A whole run starts at most five searches, however many findings there are, shared between the steps that
need one — and the short chapters may take at most two of them, so a library full of short chapters cannot
leave the gaps with nothing.

**What asks you.** The two things that cannot be undone are never automatic. **Duplicate series** offer
**Merge** per pair, and **Merge all** for the whole check, behind a confirmation that lists every pair and
marks the copy that is kept; merging is one way. Since v0.57.0 the confirmation shows each copy's chapters and its
main source with how that source is doing, and **Recommended** on the copy to keep: the one whose source still works,
then the one with more chapters (you can still pick the other). A chapter both copies have is kept **once** — the
kept series' copy, unless it is missing pages and the other is whole — and what anyone read of the other copy moves
onto it; the other copy's file is deleted from the download folder, or left where it is (and no longer listed) in a
library folder the server does not delete from. A copy someone bookmarked stays. Duplicates left by merges made
before v0.57.0 are cleaned up the same way once, by themselves, a few minutes after the update.
**Impossible chapter numbers** offer **Delete chapters**, also behind a confirmation, and a chapter anyone
has bookmarked is skipped. There is deliberately no *Fix all* for either — only Fix everything's *Fix it for me*
merges and deletes by itself, because pressing it is choosing that.
**The same chapter saved twice** (since v0.50.0) lists series where two sites' splits of one chapter are both on
disk — 335 and 335.5 from one site, 335.1 and 335.6 from another that arrived later — which updates before
v0.50.0 could download (see *Parts that sites number differently*). It warns while it finds any. Each row names
the files that arrived later and offers **Delete chapters** for exactly those; its **Fix all** does the same for
every row, after a confirmation that lists them. A part another site supplied under the first site's own
numbers, which that site lists too, is not a second copy and is not listed. Deleted files stay listed as deleted
chapters, everyone keeps their reading history, and updates do not fetch them back.
The same card lists a series that holds **two files of one chapter**: a second copy under another file name, as an
older Suwayomi library can hold (`Ch. 12 - Chapter 12.cbz` beside `Chapter 12.cbz`, a re-upload beside the first).
Those rows offer **Keep one of each**, and the card **Keep one of each everywhere**, each after a confirmation. The
first file saved stays, unless it is incomplete, and the other leaves the list as a merge's duplicate does: its file
is deleted from the download folder or set aside in a library folder the server does not delete from, its reading
progress moves to the copy that stays, and a copy someone bookmarked is kept. A part or an extra filed under its
chapter's number (`17e`, `1053a`, `47-5`) and a file whose name says another chapter are never offered. **Ignore**
keeps both, until another chapter of that series is held twice. Fix everything leaves these rows to you.

**What the nightly never does.** The safe repair never deletes a chapter, never marks one as gone, never merges
two series and never renumbers anything; with **Every night** set to *Fix everything* the nightly is Fix
everything, which can. It also never runs beside a chapter sweep: whichever starts second
waits ten minutes. Switching it off stops the schedule only — *Run now* and the buttons below keep working.
Since v0.70.0 a line under Health's header says how the last finished Fix everything went, and when — *Last nightly
Fix everything 3h ago: 1 needs you* — so a run nobody watched reports at the top of the page, not only in *Recent
repairs* (@Squeaks72's idea).

**The keys, one set per finding.** *Fix* asks the repair to look at that one chapter now (since v0.49.0 not
offered for a chapter saved with placeholder pages, which the chapter sweep re-fetches; *It's fine* is its only
key); *It's fine* records that it really is that short (the row goes grey with the date, and a greyed row's key
reads *Not fine* so you can take it back); *Fill now* fetches one series' missing chapters — from a source it
already follows when one lists them (at most 20 at a time), otherwise by searching the other sources and
following one that has most of them — and since v0.49.0 works on a series whose automatic updates are off;
*Retry now* clears a source's attempt counts whatever their age and re-checks up to ten of its series (a source
that is cooling down or switched off is reset but not asked, and the row says so); *Test*, *Clear block* and
*Turn off* act on a source, with what *Test* found shown under the row. The solver card's **Reset the solver**
clears the Cloudflare cookies and "could not be solved" marks this server is holding and ends the cooldowns of the
sources that blame the solver — it says how many — but cannot restart the solver: while the solver is not
answering, the card says to restart its container (on the desktop app, to quit and reopen Uchiyomi) instead. With a
backup solver (`FLARESOLVERR_FALLBACK_URL`, since v0.55.3) the card lists both, *Main solver* and *Backup solver*, and
says which one is not answering; the reset clears both ([the Cloudflare solver](CONFIGURATION.md#the-cloudflare-solver)). A
check whose step the nightly can run also gets **Fix all** at the top of its card; on *Chapters that would not
download* it gives every failed chapter another try now (before v0.49.0 it reset only week-old ones). Everything
a key starts is the same repair narrowed to one step, so it waits while a chapter sweep is running and says so.

⚠️ **A chapter Uchiyomi replaces keeps everyone's reading position and bookmarks exactly as they were.** If
you had "finished" the two-page notice, it stays finished — open it again to read the rest. The alternative
would be a background job quietly re-opening chapters people had closed, and pushing that to your tracker.

A file in a library you assembled yourself is only ever offered *It's fine*: replacing it is not Uchiyomi's
to do, and a re-fetch could not land on the same row anyway. A gap the nightly has already searched for is
shown greyed with what it found (*no other source lists them, checked 2026-09-21*) rather than reported
again every night; it becomes a finding again after a week, or as soon as the series changes. It greys only
when the answer was no — nobody else lists them, the series already follows as many sources as it may, or
searching other sources is switched off — never because a run did not get round to it: a series the nightly
had no search left for is not marked as checked at all, and is looked at on the next run.

**Gaps the slow archive is filling** (since v0.49.0) are not findings. When a series' slow archive is fetching
every one of its gaps — what an archive takes is fixed when it is queued (section 4, *Fetching a whole series
slowly*) — the row is greyed as being archived slowly, and the nightly repair leaves the series to the archive. Any
other gap keeps the row a finding. **Fill now** is still there, and fetches the archive's chapters at once, at the
usual pace, instead of waiting for it; the row says so before you press it.

A source you turned off yourself -- one at a time in Admin → Sources, or a whole language at once with its
**Languages** --
is listed greyed under *Source health* so the count stays visible, but it never makes the check amber: it is
your decision, not a fault. A source whose last success is newer than its last failure is not diagnosed from
the words of that old failure any more: since v0.37.0 the row shows only what is live (an empty streak, say)
instead of sending you to fix a Cloudflare problem that ended days ago, and the same holds for the *Test*
button in a source's sheet in Admin → Sources, which no longer keeps an extension source's stale verdict once its
live checks pass. The same greying marks the advisory rows, such as a solver or Uchiyomi version
that is merely behind. Since v0.41.0 the same greying covers a failing source **no series uses** — on a real
install ten of twelve not-ok sources are Discover-only noise nobody can act on — and it counts as a fault
again the moment something uses it, or it is actually in a cooldown, or (since v0.49.0) its failure is confirmed.
When an extension server is configured there is one more check, *Extension source limit*, which goes amber when
more sources are switched on than `SUWAYOMI_MAX_SOURCES` allows to register. Since v0.55.0 a series under *Series
that can no longer update* whose source is over that limit offers **Free a slot** instead of *Replace* — the source
works, it is only not loaded — which opens that source in **Admin → Sources**, where switching off a source no
series uses makes room for it. Since v0.55.1 the row names the source as the rest of Health does (the extension's own
name, not `sw:2522…`), and the source's sheet says why it is not loaded — *The engine’s limit of 25 sources is full.
Turn off a source you don’t use, or raise SUWAYOMI_MAX_SOURCES.* — with no *Replace*. A source switched on that the
engine no longer offers at all reads *no longer installed*, with *Replace*, rather than over the limit. Since v0.59.0
a source you switched off in Health registers after every working one, so it never holds a slot a working source
needs, and switching one off or back on there while the limit is full takes effect at once.

**Source health sees a failing source** (since v0.49.0, [#115](https://github.com/AngeloSha/uchiyomi/issues/115)).
Before, a source could fail its **Test** while its card said `ok` and this check said *All good*: the Test wrote
nothing down, and one downloaded chapter put the source back to `ok`. Now the check reads what each of the four
steps — search, chapter list, page list, images — was last seen doing (see *What a source's sheet knows*
under [Your sources](#your-sources)). A row names the source and leads with the step that broke — *Search
failing since 2026-09-27 08:14 — This source's extension reported an error. Last tested 2026-09-27 10:02 by Test;
3 series use it* — followed by a line for each step it has something on and, under a finding, the fix; it keeps
its **Test**, **Clear block** and **Turn off** keys, and since v0.54.0 a source that series still use as their main
source leads with **Replace** ([section 7](#replace-a-source)), wherever it is listed, *Switched off by you*
included. A failure is confirmed by a failed Test or daily check at
once, or by three failures in a row at one step in normal use, and cleared only by a later success at that same
step. A confirmed failure is a finding even for a source no series uses: turn it off, or **Ignore** it, and the
ignore holds until a different step starts failing. Greyed, for reference: a test that ran out of time (*not proof
it is broken*), and a failure nothing has checked for a week (*test it again*). The summary never says *All
sources responding normally* over any of these. The diagnosis tells the engine from the extension: *The extension
server did not answer* means only that the engine could not be reached, timed out or refused Uchiyomi's login,
while an extension that failed on its site, with the engine answering, reads *This source's extension reported an
error*.

**A rate limit is a cooldown, never a failure** (since v0.55.1). A site that answered *429* — *slow down* — at its
chapter list, its page list or its images works; it asked Uchiyomi to wait. Its row reads *Rate limited* (until when,
while the cooldown runs) and never offers **Replace**, its series still count as updating, and **Fix everything**
leaves it alone: it never replaces it, never Tests it or clears its cooldown, retries none of its failed chapters and
fetches nothing through it during the run, and lists what it holds back — and every chapter a rate limit failed —
under what clears by itself, never under what needs you. Before, five refused image downloads in a row read as *Images
failing*, Fix everything moved the series off a source whose searches and chapter lists answered fine, and its retries
ran straight into the rate limit again.

**A site that says it is offline** (since v0.49.1). A site that answers with its own maintenance page — a small page
whose title says *temporarily offline*, *maintenance* or *be back soon*, with none of the site's own markup — reads
*The site says it is offline (its own page)*, with the fix *Wait for the site to come back, or find other sources
for its series.*, and its step's line says *the site says it is offline*. Before, such a page parsed as an empty
list and the row blamed the site's markup; the built-in Madara and Manganato engines now recognise it, the series
keep their chapter lists, and no empty streak builds up. The row of a failing or switched-off source that is some
series' main source carries **Find other sources ({n} series)** (section 4, *Find other sources*), and so does a row
of *Series that can no longer update* whose reason is its source; the run and its results are in a card under the
checks.

**Extension engine** (since v0.49.0) is one row about the engine itself, when there is one or series depend on
one: *Switched off* or *Not set up* (a greyed line saying how many series from extensions keep their chapters and get
no new ones until it is back), *Not answering* (amber, with how often Uchiyomi has asked since; it keeps asking
every 5 minutes by itself), or ready, with whether the engine's own Cloudflare helper is in use. A helper that is
off, or points at `localhost` where no helper runs, turns the row amber while an extension source is seen behind
Cloudflare, and is a greyed line otherwise. When Uchiyomi has a helper of its own to share (`FLARESOLVERR_URL`),
the row has **Connect**: it points the engine at that helper and switches it on, with nothing restarted — the same
key as in the strip at the top of **Admin → Sources**, where the row's **Open** leads, with the setup steps and
**Check again**. When the engine cannot say what its helper is set to (just now, or it is too old to report it)
while a source fails with the engine's own *Cloudflare bypass currently disabled*, the row reads *It cannot use its
Cloudflare helper*, with **Connect** wherever there is a setting to change. Series from extensions that cannot
update now say why under *Series that can no longer update*: *…can't be reached because the extension engine isn't
answering*, or *is off*, instead of "over the source limit".

**Chapter numbering** (since v0.49.0, [#116](https://github.com/AngeloSha/uchiyomi/issues/116)) lists, by name, the
series whose numbering needs an admin (section 4, *Chapter numbering*). Most are held — nothing new downloads for
them until an admin decides: a source that numbers many different posts the same, or since v0.103.1 one that counts
its specials as chapters, was found under them (**Review renumbering** or **Keep the source's numbers**, the same
choice as on the series page); an admin's choice, a
renumbering or its undo, waits to be applied, or an extension setting changed the source's numbers (**Review
renumbering**); or a renumbering is being carried out, or was cut off by a restart, which the series' next check
finishes, so that row has no key. A weaker sign on a series in the source's numbers is a finding too, with the same
two keys, though that series keeps updating. Greyed, for reference: a series Uchiyomi numbered by posting order on
its own in the last two weeks, with **Keep the source's numbers** to go back (after the same review), and one an
admin kept on the source's numbers although its source numbers this way, with **Review renumbering**. **Open** leads
to the series page, with its renumbering plan open on a row that waits for review; a row about an extension's source
also links to that extension's own settings (**Source settings**).

![Library health](shots/admin-health.webp)

**Admin → Libraries** also lists every series you have removed, with **Put back** to restore one exactly as
it was. Removing happens on the series page itself (section 4) or over a selection on the Library page
(section 3); this is where hidden series go and how you get them back. A row whose files you have since
deleted says so — its caption leads with *files deleted*, and a second line under it reads: *The chapter
files are gone. Put back lists them as deleted from the server; Fetch again on the series page brings back
the ones Uchiyomi downloaded.* The button is the same **Put back** and still works: the series comes back
with those chapters listed as *Deleted from the server*, where *Fetch again* brings each one that
Uchiyomi downloaded (under the download folder) back onto the same row (section 4); a file that lived in
your read library is yours to put back by hand. *Delete files* is not offered twice. Once the files are gone
the row offers **Forget** instead (section 12) — the one step here that cannot be undone.

### Renaming folders and deleting files

By default Uchiyomi never writes to your library: every edit you make -- titles, covers, chapter numbers --
is stored in its own database, and your files are left exactly as they are. Turning that off is deliberate
and takes one step, because it means handing the app write access to your collection:

```
PUID=1000    # id -u
PGID=1000    # id -g
```

Set those to the user that owns your library and restart. The startup log says which way it went, so
`docker compose logs uchiyomi` answers "why is the button missing" without you having to guess.

**Rename folder** is on the series page, in **More → Admin** next to *Edit details*. It moves the folder
on disk and rewrites the chapter paths, and it keeps chapter ids and everyone's reading progress, so nothing
is marked unread and nothing is re-downloaded. It refuses outright unless *every* folder the series occupies
is writable: a series often spans your library and Uchiyomi's own downloads folder, and renaming only one of
them would leave the old name in place for the next scan to pick up as a second, half-read copy.
If the folder was renamed by hand, changing only its capitals (`Manga` to `manga`, in a file manager), there is nothing
at the stored name to move: the rename is refused with a message naming the spelling the disk uses, and the next
library scan picks the series up under that name.

**Delete files** is on **Admin → Libraries**, and only for a series you have already removed. The reversible
step always comes first, and the irreversible one asks you to type the title. It deletes the chapter files
and keeps every chapter row and every progress row, so the record of having read something survives the
files: each row whose file it removed is marked *deleted from the server*, the same mark the chapter-level
delete and the read-chapter cleanup leave, so the updater never fetches those chapters back on its own and
*Put back* afterwards is honest about what comes back. The dialog counts the files it would actually delete
(*This deletes N chapter file(s)*), not the chapter rows. The count it reports is files actually removed.
A chapter whose file was already gone is marked *deleted from the server* too, but only when that root is
provably mounted — the same proof the *Verify chapter files* task in section 12 uses: at least one chapter
file of any series is present under it (a folder is not proof) and no more than nine in ten of the files
looked at are absent. That is what lets a series whose folder you removed by hand on the NAS be forgotten:
the toast says *Its files were already gone. Its chapters are marked deleted.*, and the row offers *Forget*. On a share
that is not mounted every file looks gone, nothing is marked, and every row stays as it was. Since v0.95.0
([#328](https://github.com/AngeloSha/uchiyomi/issues/328)) the dialog then asks, *24 chapter files are not on disk*,
because a small library whose folders you deleted yourself looks the same: if you deleted or moved them, **Mark them
gone** marks them, and the row offers *Forget*. It refuses when the library folder is empty or cannot be opened, which
is what a share that is not mounted looks like. Only a folder that still holds one of the series' files must be
writable, so a library Uchiyomi may only read (no `PUID`) no longer stops this. A file the server is not allowed to look at (a folder whose
permissions slipped, a disk error) is not taken for gone either: it is left on disk, its chapter is not marked,
the series folder on that root stays, and the toast says how many files could not be checked and asks you to
check the folder's permissions. Deleting a merge survivor's files also removes the
folders of the series merged into it. There is no bulk form of this on purpose: *Select all* plus one tap
must never be able to wipe a hand-curated folder.

**Typing the title (since v0.42.0).** Every dialog that asks you to type a series' title to confirm it —
*Remove from library*, *Delete files* and *Forget* — now compares what you typed the way it is drawn
rather than byte for byte. Curly quotes and apostrophes, en and em dashes, an HTML entity the source never
decoded (`&amp;` for `&`), invisible characters and doubled or non-breaking spaces all match their plain
keyboard equivalents, in either direction, and so does an accent typed a different way. Case is **not**
folded: that is visible, and the same dialog confirms deleting a member. Before this, a title carrying any
of those simply could not be confirmed from a keyboard — 38 of 241 series on one real library — and the
server applied the same strict rule, so the button was dead rather than the request refused. A **Copy
title** button now sits beside the box as well, whenever the browser offers a clipboard (over plain `http`
on a LAN it does not, and the button is then hidden rather than broken).

### Library maintenance: Scan, Verify chapter files and Rescan everything

Three tasks on **Admin → Settings → Maintenance** look at your chapter files, and each does one thing:

| | What it does | What it never does |
|---|---|---|
| **Library scan** | Adds every chapter file it finds and updates the ones it knows. A file that comes back after it was marked gone is picked up again, on the same row. Since v0.55.7 it reads a series' details (ComicInfo) from its first chapter file only when that file changed since the scan before, so a rescan of a large library on a slow share opens far fewer files. | Remove anything: a chapter whose file is gone stays listed as it was. |
| **Verify chapter files** | After a database restored without its files (section 12): marks the chapters Uchiyomi *downloaded* whose file is gone, so the next sweep downloads them again onto the same rows. | Mark a chapter in a library you built by hand; it only counts those. |
| **Rescan everything** (since v0.55.4) | For a library you built by hand: finds the chapters whose file is gone from your own folders, shows you first, and marks them *File no longer on disk* when you press **Apply**. | Erase a chapter, touch a file, hide a series, or change what anyone has read. |

**Rescan everything** ([#150](https://github.com/AngeloSha/uchiyomi/discussions/150)) is for files you deleted, moved
out or renamed by hand. **Start** scans the library, then looks for every chapter's own file; nothing changes yet. The
panel under the row says how far it has got, then what **Apply** would do: *37 chapter files are gone from your folders
· 3 were probably moved or renamed (kept) · 4 in the download folder, left to Verify chapter files · 2 series with
nothing left*.

- **Gone from your folders** is what Apply marks. The chapter stays in its series, greyed, reading *File no longer on
  disk* (never *Deleted from the server*: nothing deleted it), and everyone's progress, bookmarks and notes stay on it;
  the sweep does not fetch it back. Put the file back and the next scan picks it up again on the same row.
- **Moved or renamed (kept)**: a file renamed in place, or moved into another folder, is a new chapter to the scanner,
  and its old row looks gone. When the old file's fingerprint matches a file that is there, the old row is kept — the
  reading history is on it — and listed under *Which ones were probably moved or renamed*. Since v0.55.7, when both are
  in the same series, **Apply** points the old chapter at the new file and removes the copy the scan made, so the
  chapter shows once, with everyone's progress, bookmarks and notes (*3 files were moved or renamed within their series:
  on Apply their chapters follow them, reading history kept*). A new copy someone has already opened is never removed:
  both are kept (*1 moved file kept beside its old chapter: both have reading history*). A file moved into another
  series is left as it is.
- **Fingerprints** are what tell a moved file from a gone one, and a file can only be recognised after a move if it was
  fingerprinted before it. Since v0.55.7 that happens a few minutes after a scan finds a new file (and every six hours,
  as before), so if you reorganise files you have only just added, give it those few minutes after the scan first. A
  chapter that was never fingerprinted is recognised by its file instead: moving a file keeps its name, its time and
  its size, so a file of the same name in another folder, with exactly the same time (and size, when both are known),
  that turned up after the chapter's own file was last seen, counts as the moved file — but only when no other file
  anywhere could be it. Two copies with the same name and time, a file that was already there beside it (two folders
  unpacked at the same moment), or a file renamed as well as moved, are not guessed at: the chapter is listed as gone,
  as before.
  Admin → Settings → Maintenance → **Fingerprint library files** says what its last pass did, including files left for the next pass
  because they were still being written. A library folder that looks unmounted — not there, empty, or with no
  chapter file the library knows there (or more than nine in ten missing), as a network share or removable drive that
  isn't mounted leaves it — is skipped by this pass and by the page-fingerprint pass, and its files wait for a pass
  that finds them, rather than being stamped unreadable for good.
- **In the download folder**: chapters Uchiyomi downloaded are *Verify chapter files*' to mark, so that the sweep
  fetches them again; here they are only counted.
- **Series with nothing left**: every chapter's file is gone. Each one is a link, and nothing is hidden or removed:
  open one to *Remove* it. When all its files went into one other series, it says which (*Its files are now in
  “Zagor”*). *Which ones were probably moved or renamed* lists up to 200 files, then how many more.
- **Merge into the series their files went to** (since v0.55.7, optional): when every chapter file of a series moved
  into one other series — you unpacked *Zagor* into folders of 100 chapters, each became a series, and then you moved
  them all into one *Zagor* folder — the preview offers *Merge “Zagor 1-100” into “Zagor”*. Tick the ones you want:
  **Apply** merges each into the other series, with everyone's reading history, bookmarks, favourites, ratings, lists
  and the tracker link (when the other series has none), and its chapters follow their files as above, so each chapter
  shows once. A list that held the old series holds the other one, once. An AniList link found automatically goes
  across as *Check online matches* would judge it there: it counts as checked only when the other series goes by every
  name the old one did, otherwise the check looks at it again (and until then *Duplicate series* does not group by it). Apply checks each one again first — a series that got a file back, or one hidden, merged or being renumbered
  since the preview, is left alone (*1 merge left alone: the series changed since the preview*). Nothing is merged
  without its tick, and nothing on disk is touched.
- A folder (`/library`, `/library-dl`) with no file behind any of its chapters, or with more than nine in ten gone,
  *looks unmounted*, and nothing under it is touched — the rule *Verify chapter files* follows. A file that could not
  be checked at all (a permission, a disk error) is never called gone.
- **Apply** looks at every file again before it marks it, with library scans held off: a file that came back since the
  preview, or a chapter renamed or renumbered since, is left alone. It is refused when the preview is more than 30
  minutes old (run it again), and while a chapter sweep, the library repair, *Fix everything*, *Verify chapter files*,
  *Delete read chapters* or a library scan is running — the message says which. The Tasks line keeps what it did
  across restarts: *36 chapters marked as no longer on disk · 1 back on disk before Apply, left alone · 2 series
  renumbered by the new rules*.
- A series that is downloading or being checked when Apply reaches it — a *Fetch*, the slow archive's next chapter,
  *Fetch newest*, a check for new chapters — is left alone, neither marked nor renumbered (*1 series had a download or a
  check running and was left alone*): run it again when that is done. Every other series it changes waits for it: a
  *Fetch* there says a download is already running, the slow archive takes its next chapter once Apply has finished,
  and (since v0.55.7) the chapter sweep comes back to it later in the same sweep, or checks it first next time.
- It never runs by itself — not at start-up, not on a schedule — for Verify's reason: a share that is not mounted yet
  looks exactly like a library with every file gone.

**Numbering hand-named files again (optional).** A chapter scanned before v0.55.2 keeps the first number in its file
name (section 3), so `Vol 2 Ch 5.cbz` is still chapter 2 and `Batman (1987) #12.cbz` is 1987. The preview lists every
series the newer rules would renumber, with what that costs: how many chapters change, how many readers finished one of
them, how many carry a number you set by hand (those keep it), and, for a series linked to a tracker, how many finished
chapters would go up or down there — with a few examples, `Batman (1987) #12.cbz: 1987 → 12`. Tick the series you want;
**Apply** renumbers only those, all at once, and the scanner reads them by the new rules from then on. Nothing is sent
to AniList or the other trackers at that moment: the next chapter a reader finishes in the series sends its number as
usual — a higher one is taken, and a lower one the tracker refuses, keeping the number it has. A series numbered by
posting order, or in the middle of a renumber, is not listed.

### Deleting chapters after they are read

**Admin → Settings → Downloads → Delete read chapters**. Off by default, and turning it on asks
you to confirm, with the number of chapters that would go on the first run in front of you (and the day count
it will use — a *Wait (days)* you have just typed is saved along with the switch, so the job never runs at a
value the row no longer shows). It is the only scheduled job in Uchiyomi that destroys anything.

Once it is on, an hourly job deletes the file of any chapter that **everyone who started it has finished**,
after however many days you set. Zero days is allowed and means the next run takes it. The wait is counted
from the moment the *last* reader finished, so re-opening a chapter starts it again.

What it will not touch:

* a chapter **somebody is partway through** -- one unfinished reader keeps it for everybody;
* a chapter **nobody has read**;
* a chapter anyone has **bookmarked** (a bookmark points at a page inside the file);
* a chapter someone has read **only over OPDS page streaming** (since v0.108.0,
  [#377](https://github.com/AngeloSha/uchiyomi/issues/377); section 9): that is worked out from the pages a reader
  fetched, which a reader loading pages ahead fetches too, so the file stays until they read the chapter here or in
  KOReader, or mark it read;
* a chapter **the sources no longer list**, or list only in a way that cannot be downloaded (only from a group you
  blocked, or only as a link to the publisher, as MangaDex keeps a licensed chapter): the file here is the last copy.
  A file holding several chapters is kept if any one of them is missing. The list is the one from the last check that
  found chapters: a series with no list yet is judged by the rest of these rules, and one removed from its source
  altogether keeps its old list, so this rule does not cover it;
* anything in a library you assembled yourself. Only Uchiyomi's own downloads folder is ever pruned. Your
  files are yours, and this job does not get an opinion about them.

The chapter a series' **cover** comes from goes like the rest (since v0.97.0,
[#332](https://github.com/AngeloSha/uchiyomi/issues/332); it used to be kept for good, one chapter in every series).
When the cover really is that chapter's first page — the series has no cover picture of its own, or you chose *Use the
first page* — the job keeps a copy of the page first, so the cover stays the same.

What survives: the chapter itself, and everyone's reading history. The chapter stays listed on the series
page, marked *Deleted from the server* (the same mark an admin's *Delete from server* leaves — the row does
not say which it was, and the reader who opens one is told the file was deleted by an admin or by this
cleanup), and nothing is marked unread — so nothing is pushed to AniList and no count changes. It is
**not** downloaded again by itself; the record of having had it is what stops the updater fetching it back
the same night. *Fetch again* on the series page (section 4) brings it back, and a chapter fetched again is
only deleted after someone finishes the *new* copy: the job compares each reader's finish time against the
file on disk, so old reading history never condemns a fresh download.

If the downloads folder is not there when the job runs — a network share that is not mounted right now, so
every chapter it was about to look at is missing along with its folder — the run stops and says so in the
task's result instead of marking every chapter it could not find as deleted. The same goes for a bare mount
point a chapter sweep has written new downloads onto while the share was down: before it marks any chapter
whose file it did not find, the job looks for every chapter file in the downloads folder, and when none is
there or more than nine in ten are missing it stops, marks and deletes nothing, and says how many (*stopped:
26 of 27 chapter files in the download folder are missing; is the download volume mounted?*). A single
series whose files you removed by hand is different: with the rest of the folder present, its chapters are
marked as gone and the run carries on. A chapter whose file the server may not look at (a folder it has no
permission to read, an I/O error) is never marked: it is counted as failed and tried again on the next run. A series you have hidden is never examined at all — *Delete files* is the way to drop
its chapters.

That same comparison is why the first run takes fewer chapters than you might expect on a downloads folder
that was copied without its modification times — every file then looks newer than the reads of it, and the
job fails toward keeping. It corrects itself as chapters are read again.

**Admin → Settings → Maintenance → Delete read chapters** shows the last run, how much it freed, and how many chapters are
waiting. **Run now** is there if you would rather not wait for the hour.

**Why a read chapter is still there** (since v0.96.0, [#332](https://github.com/AngeloSha/uchiyomi/issues/332)): with
`LOG_LEVEL=debug` in `.env` (and a restart), every run writes lines starting `[cleanup]` to the server log
(`docker logs uchiyomi`). They give the day count, how many read chapters are in the downloads folder and how many are
due, and then, for the rest, how many each rule above keeps, with a few of them by title and number: *12 kept: the
sources no longer list it as one they could fetch again, so it is the last copy -- e.g. "Hound" 7, …*. With the switch
off, the line says that instead.

**Show missing chapters in Mihon** (**Admin → Settings → Series & chapters → More options**, off by default, since
v0.42.0) is for libraries that deliberately hold less than the sources list. Mihon works out how many
chapters a series has from the list Uchiyomi hands its Komga extension, so it counts what is on disk: turn
this on if you run the cleanup above, if you **follow** series without fetching them, or if you use a
**chapter floor** — otherwise the trackers behind Mihon see the part you kept rather than the series. With it
on, the chapters this server never downloaded and those whose files the cleanup deleted are listed beside the
ones it holds, marked *not downloaded*, and count towards the chapter total Mihon reports to AniList and MAL.
They cannot be opened, on purpose: tapping one gets Mihon's own empty-chapter message rather than a
placeholder page, because viewing a page would mark the chapter read. A series you have finished still shows
as *Completed* — a chapter that can never be read is listed, not counted as unread. Only the Mihon extension
sees these rows: the app, OPDS and offline reading list what is on disk exactly as before, and turning the
switch off puts the list back at once.

**Show deleted chapters as ghosts** (**Admin → Settings → Series & chapters**, off by default) changes how a
chapter whose file was deleted on purpose looks — by the cleanup above, *Remove chapters*, *Delete chapters* or
*Delete files*. Instead of a row marked *Deleted from the server*, the series page shows it like a chapter not
downloaded yet: a grey row saying *deleted*, with its read tick, **Mark read / unread** and ☁ **Fetch** to bring
it back; Mihon lists it as *not downloaded*, as the switch above would. Nothing else moves: the chapter keeps its
place, everyone's reading history and its counts, and it is still not downloaded again by itself. A chapter whose
file *Verify chapter files* found missing is not one of these — the hourly check fetches those back — and keeps its
own look, as does a file gone from a library you built by hand (*File no longer on disk*). A copy saved on your
device keeps the row a chapter you can open. Anyone allowed to download may press ☁ to bring it back onto its own row,
with everyone's place in it: it fetches the copy a **Fetch** of that chapter would take now, from the sources the
series follows — so a chapter deleted before the series moved to another source comes back from the new one. Only
when none of them lists the chapter is the copy it was first downloaded from asked again, while that source is still
installed, switched on and not cooling down. Tapping the row opens its versions, where **Fetch** beside a copy takes
exactly that copy. To bring back many, select them and press **Fetch**: the ones the sources list come back as one
download (since [#437](https://github.com/AngeloSha/uchiyomi/issues/437) that is all it takes after a series moved
source — no need to remove the series and add it again). When a chapter cannot come back, the message says why and
what to do: a file from a library you built by hand, or one holding a range of chapters, cannot be put back in place,
but a copy picked under its versions can still be fetched.

Since v0.43.0 the missing chapters can be marked read on the series page (section 4, *Marking chapters you
don't have as read*), and with this switch on the marks reach Mihon:

- Mihon's last-read chapter is the higher of two answers: v0.42.0's (missing chapters skipped) and the run
  through the chapters you marked. It never drops below what v0.42.0 said, and it rises only through a
  contiguous run of marks.
- The chapter counts include the missing chapters only for a reader who has marked at least one of the ones
  listed now **on the series page**. That reader reaches *Completed* by marking the rest; everyone else keeps
  v0.42.0's counts. A mark on a number the sources no longer list is ignored, and so is one the phone's own
  sync wrote: Mihon sends that sync on every refresh, so counting it would take a series you had finished out
  of *Completed* without you touching anything.
- A sync from Mihon up to chapter N also marks every listed missing chapter at or below N on the server, so
  the phone and the series page agree. It tells AniList, MyAnimeList or Kitsu something only when it marked a
  chapter above everything you have finished here — ticking missing chapters on the phone reaches your tracker,
  a refresh repeating what the server just told it does not.

With the switch off, the Komga API answers exactly as it did in v0.42.0, and marks are neither read nor
written there.

**Merging duplicates** is on **Admin → Health**, attached to the duplicate check that finds them: where it
reports the same title sitting in your library twice, **Merge** folds one into the other. Every chapter and
every progress row moves to the survivor. Chapters that look like duplicates are **kept**, not removed --
dropping one would mean folding two progress rows into one, and getting that wrong marks chapters unread and
then pushes that to your AniList account, where it cannot be undone. **A merge is one-way.** The absorbed
series cannot be un-merged, removed or deleted afterwards (the routes refuse it as *merged*), because the
progress rows were re-keyed to the survivor and the list of what moved is not kept; its folder stays on disk
and keeps being scanned into the survivor. The batch importer knows about it: a title that was merged away
reads *already in your library* and links to the survivor, rather than being offered for adding again as a
duplicate. Merging is transitive: when a series that has itself absorbed others is merged, everything it
absorbed is re-pointed at the new survivor in the same transaction, so a title folded in two merges ago
still counts as owned by the final survivor — on the scan (its folder's chapters keep filing under the
survivor) and in the batch importer (a backup or tracker entry with that spelling reads *already in your
library* rather than being re-added via another source).

**Libraries:** split one collection into several, then choose per member which ones they can open. This lives
on **Admin → Libraries**.

A library is **one or more folders, plus any series you file into it by hand**. Give it its folders by
ticking them as you browse your library root, or by typing a path and pressing **Add**; each chosen folder has
its own key to take it out again. The count of what would move appears before you commit, summed over every
folder, and saving moves exactly that. So one library can be "every source folder except the two I keep apart"
without a library per folder: tick the ones it holds and leave the others to the default library or to
libraries of their own. A folder belongs to one library at most: one another library holds says whose it is
in the browser and cannot be ticked. A library's card shows its first folder and how many more it holds.

Libraries are *declared*, not guessed. The obvious alternative -- treating every top-level folder as a
library -- would be wrong on most existing installs, because that level usually holds the source names the
downloader wrote. Uchiyomi still suggests folders it can see, at any depth, with the ones that look like
source names sorted last and flagged `source?`.

**Libraries may sit inside one another.** With `Manga` and `Manga/Seinen` both declared, a series under
`Manga/Seinen` belongs to the inner one: the most specific folder wins, whichever library holds it and however
many other folders either library holds. Removing the inner one, or taking `Manga/Seinen` out of it, hands its
series back to `Manga`, not to the default.

**AniList privacy per library** (v0.55.8,
[#168](https://github.com/AngeloSha/uchiyomi/discussions/168)). Each library card, the default library included, has
**Look up art and metadata on AniList automatically**. Turn it off to stop background art, title/id, reading-direction
and type lookups for series currently filed there, including the startup online-match check and scheduled enrichment.
Nothing already learned is erased, and moving a series follows the destination library's choice. Admin Art, Relink,
Check online matches, tracker import/sync and Discover still work when you choose them; those manual actions say that
they may contact AniList.

**ComicVine for comics** ([#508](https://github.com/AngeloSha/uchiyomi/issues/508), @Kedryn's idea). Western comics are
mostly not on AniList, so a comics library can use [ComicVine](https://comicvine.gamespot.com) instead: tick **Look up
comic details on ComicVine automatically** on its card (ticking it unticks AniList's box, and the other way round — a
library uses one or neither). ComicVine needs a free API key, which comes with a ComicVine account: paste it under
**Admin → Settings → Series & chapters → ComicVine API key** (or set `COMICVINE_API_KEY` on the server, see
CONFIGURATION.md). The key stays on the server; the page only says whether one is set. Without a key, or for any library
that did not choose ComicVine, nothing is sent to ComicVine.

With both, each series in that library is matched to its ComicVine *volume* (a run, such as *Saga* (2012) or *Batman*
(2016)) — right away once the box is ticked and a key is set, in either order, then with the nightly repair for series added later. The match goes by the
series' name, and by the year when the name carries one in brackets, as comic folders usually do: a series called
*Batman (2016)* gets the 2016 volume. When the name alone fits two volumes and there is no year, nothing is guessed. A
match gives the series ComicVine's cover where it has no cover of its own from a source or an earlier find, and, with
**Fill in missing details** on, ComicVine's description where it has none — never over what the files, the source or
you in **Edit details** said. A series ComicVine had nothing for is looked up again after a month. ComicVine allows a
key 200 requests an hour, so the server asks about at most 150 series a run, one at a time, and remembers the answers.

To see or change a series' match, open the series, then **More → Edit details → Details**: with a key set, a **ComicVine** row searches ComicVine for any series (prefilled with
its name and year): **Link** picks its volume by hand — the nightly then leaves that choice alone — and **Use
description** puts the volume's description into *Description*. **Unlink** hands the series back to the automatic
match.

**Age rating.** A library can carry one, and everything in it inherits it, so marking a shelf 18+ is one
action rather than two hundred. A single title can still be rated differently from its own page, which is
what makes an exception possible. Unrated stays visible to everyone on purpose.

**A library rated 18+ is also kept off the shelf.** Not just from members with an age limit, but from
everybody, until somebody asks for it. It stays out of the home rails, the library grid, search, browse,
your collections, updates, history, bookmarks and the OPDS feeds, and its tab does not appear on the Library
page. (An OPDS reader has no button to press, so for it the choice sits on its own credential:
**Profile → Connections → External readers → Include 18+ content in this reader**, off by default.) A **Show 18+** button sits beside the sorts on the Library page and brings it all back; the reveal
lasts until you close the browser and then it hides itself again. The button only appears for accounts that
actually have such a library, or a single series rated 18+ (since v0.115.0), and never for one whose age limit is below 18. While the reveal is on, a line above
every page says *18+ titles are showing* with a **Hide 18+** key, as Incognito reading's does, so a series page or
search you reached from the Library still says so and still has the way back (since v0.70.0, @Squeaks72's idea).

**Since v0.42.0 the same reveal also covers adult providers on Discover.** A source whose extension
declares itself adult used to keep listing itself, and painting its newest and popular covers, on the one
screen where things appear without being asked for — on one real server twelve of the fourteen sources
switched on. With the reveal off, such a source is left out of the provider list and its sheet, its newest
and popular walls answer nothing, and the search across all your sources does not even ask it, so no
request goes to that site at all. The **Show 18+** button is on Discover too — beside *Newest from your
sources*, where it stays while you search — and brings the lot back for the rest of the browser session.
It appears there whenever something is being hidden, so an install with adult providers and no 18+ shelf
still has the switch. Since v0.55.4 the search also leaves out 18+ titles from providers that are not 18+ themselves
while the reveal is off — a MangaDex title rated erotica, a title an extension tags *Erotica* or *Pornographic* (since
v0.105.0), a result carrying one of the genres below — and with it on,
its *Hide 18+* and *18+ only* chips (section 6) sort them out. Three things are deliberately left alone, because you named them yourself: opening a
provider's own page for a title, adding it, and *Find missing chapters* on a series whose own source is
adult. Hiding those would stop a series you already own from being filled, which is breaking the library
rather than tidying a screen.

This is about what turns up unasked, not about access. A link, a bookmark, an offline download and reading
progress all keep working while the library is hidden, because losing your place is not tidying. An age
limit below 18 is the other thing entirely: those sources are refused by name whatever the button says.

**The reveal can also cover genres.** Rating a whole library 18+ is the only thing the
switch knew about, so keeping, say, *Ecchi* off the shelf meant moving those series into an 18+ library — a
filing decision made to get a display outcome, and one the scanner argues with on the next rescan.
**Admin → Settings → Series & chapters → 18+ filter** says it directly instead: tick the genres (the list is the genres your
library actually has). With **Show 18+** off, a series carrying one of those genres leaves the same places an 18+
library does. Nothing is refiled and nothing is refused: it is the same surfacing filter, with the same exceptions as
above. One title that is tagged wrongly, or that you simply want to keep, can be let through on its own: **Edit
details → Always show** on the series page. The **Show 18+** button appears on Library and Home whenever the list has
something in it or a source is rated Adult only, even with no 18+ library (never for an account whose age limit is
below 18). The list is empty until you tick something, so an existing server behaves as before.

**Rules per library** ([#535](https://github.com/AngeloSha/uchiyomi/issues/535)). The same sheet lists your libraries.
Light one and every series in it is kept off the shelf while **Show 18+** is off, as if the library were rated 18+, and
its tab on Library hides until someone shows 18+. Unlike rating the library 18+ (in its own settings), this is tidying
only: an account whose age limit is below 18 can still open those series from a link or a bookmark. Libraries already
rated 18+ are named under the list, since they are hidden either way. And a lit genre can be narrowed to some libraries:
under the genres, tap one and pick the libraries it should count in. A tag your 18+ library uses, say *Yuri* or a
franchise name, then stops hiding the same tag in your other libraries, and it no longer marks Discover results as 18+
either, since those are in no library. A genre with no libraries picked counts everywhere, as before, so nothing changes
until you pick some.

**A whole source can be rated Adult only** (since v0.73.0, [#256](https://github.com/AngeloSha/uchiyomi/pull/256) from
@Squeaks72): **Admin → Sources**, open the source, **Age rating**. **Automatic** leaves it to the source: adult when its
extension says so, else open to everyone. **Adult only** makes the whole source adult, whatever its extension says —
useful for a site you added by address or a built-in source, which can never say. That is a permission, not tidying:
accounts limited below 18 cannot use the source at all, by any route, as with a source whose extension declares itself
adult; and with **Show 18+** off it leaves Discover, search and the latest and popular lists. Series already in your
library keep their own ratings. Nothing rates a source *below* its extension's flag: that would open a whole site to
accounts limited below 18. The 18+ filter's old *Sources to treat as adult* chips were the same list, so a source you
had ticked there is rated Adult only now — and, since v0.73.0, refused to accounts limited below 18.

**A server only adults use can stop hiding 18+** (since v0.105.0, [#406](https://github.com/AngeloSha/uchiyomi/issues/406)
from @StrayaJake): switch off **Admin → Settings → Series & chapters → Hide 18+ until someone shows it**. Then nothing is
hidden for anyone — in the web app, OPDS readers and the Komga API alike — and the **Show 18+** button, the line above the
page and the 18+ filter's genres go away. Age limits are a different thing and still apply: an account whose limit is below
18 sees only what its limit allows. It is on by default, so an existing server behaves as before.

**Access.** **Access** on a library row lists who can open it. One thing worth knowing: a member with no
limits set can open every library, including ones you add later. Unticking them here is what turns that into
an explicit list -- so granting a library to an unrestricted member changes nothing, and revoking one is what
narrows them.

**Filing a series by hand.** Edit any series and set **Library**, or select several on the Library page and
use **Move to library**. A series filed by hand stays put: rescans, newly created libraries and changing an
existing one's folders all leave it alone. Set it back to **Automatic** to hand it to the folder rule again;
removing the library you filed it into does that too (since v0.55.1).

The picker marks the current library; mixed selections have no current badge. Moving between shared libraries
keeps files in place. Selecting **your private library**, or moving your private copy to a shared library,
asks for confirmation before changing who can read it. These visibility changes move the series folder across
all of its storage roots and preserve series, chapter and progress IDs. A failure restores the original folders
and catalogue; a conflicting destination or busy reader is refused. Another account's private copies are never
available, including to admins. Linked editions must be unlinked before changing visibility.

**Automatic** preserves visibility and follows the folder rule; it never publishes a private copy. The bulk
result reports any skipped series. Earlier private reading history stays private after publication, and existing
private AniList entries are not made public automatically.

Nothing changes until you declare something. A fresh install and an upgraded one both start with a single
library covering the whole root, no reading progress moves, no files are touched, and removing a library
returns its series to whichever library still covers their folder.

![Libraries](shots/admin-libraries.webp)

Once you have more than one, the Library page grows a row of tabs to switch between them.

**Members:** create accounts (user or admin), reset passwords, and per-user controls: make admin/member,
disable, or allow/deny downloads. Each row shows whether the member has 2FA on, and the provider's name on an account
linked to single sign-on. **Opens at home without a password**, on *New account* or on a member's card, makes a
profile that opens from your home network with no password (§2): never an admin, and with a password as well it signs
in with it from anywhere else. Choose who manages it, the account that switches to it from its profile photo; under
the switch, Members says the address the server sees you at and whether that is at home. **Remove password** leaves
such a profile opening at home alone. **Can make profiles** lets a member add up to six of their own, under
**Profile → Account → Profiles**; each starts with no more than that member may see. On a server that signs in through its provider only (since v0.63.0), Members makes no
account and resets no password: a card says where accounts come from instead, the provider's sign-in, and whether
it makes new ones (`OIDC_ALLOW_SIGNUP`). Everything else here works as before.

**What a new member starts with** ([#208](https://github.com/AngeloSha/uchiyomi/issues/208)). The *When someone signs
up* card, beside *New account*, sets it for every account no admin chose for: someone who signs up while **Admin →
Settings → Open registration** is on, or who signs in through your provider for the first time (`OIDC_ALLOW_SIGNUP`). It
has a member card's own three chips, with the same panels: downloads, library access and the age limit. Pick one library
there and every new account opens that library alone, from its very first visit; before, each new account had to be
limited by hand after it had already seen everything. The defaults never change an account that exists, nor one you make
here, and the server's first admin starts with everything; an account the provider makes an admin sees everything while
it is one, and has the defaults if the provider ever makes it a member. Until you set one, a new account opens every
library, has no age limit and may download, as before. Remove a library the defaults name and it leaves them; if it was
the last, new members see nothing until you choose again, never everything. The card says when nobody can sign up. On a
server that signs in through its provider only, the chips are on the *New accounts* card.

Each member also has an **age limit**, next to their library access. Set one and anything rated above it
disappears from that account entirely: the library page, search, the reader, the offline downloads and any
external OPDS app. Admins are never limited.

Ratings themselves come from `ComicInfo.xml` when a chapter carries one, and you can set or correct any
series from its own page under **Edit details**. Your correction survives a rescan.

**Reading direction** sits in the same **Edit details** dialog. *Automatic* says what it currently resolves to
and what said so — the chapter files, the source or AniList — and a series nothing speaks for reads as a
webtoon (left to right). Pick *Right to left*, *Left to right*, *Webtoon* or *Vertical* to overrule it; the
choice survives rescans and wins over everything detected, and *Automatic* hands it back. It is what the
reader's *Series default* direction follows, what a downloaded chapter carries offline, and what the
Komga-compatible API reports to Mihon and other Komga clients.

**A series with no rating stays visible to everyone.** That is deliberate: almost nothing in a real library
is rated, so hiding unrated content would empty a child's account rather than filter it, and would read as
the app losing the library. Rating a series opts *that title* in to being filtered — it never opts the rest
of the library out. This means an age limit is only as good as the ratings you have set, which is the honest
trade for not breaking every existing install.

Each member also has **library access**. The default is *all libraries*, which is the **absence** of any
restriction rather than a list of every library -- so a member set to "all" also sees libraries you create
later, without you having to remember to grant them. Restrict someone to a subset and the libraries they were
not granted disappear from their library page, search, the updater feed, OPDS, and the image server. There is
no route that answers for a library a member cannot open.

One limit worth knowing: restricting access applies immediately on the server, but chapters and images a
member already opened or downloaded may remain in that browser's own offline storage until they clear it.
The server cannot reach into a device it does not control. The same applies to the offline grace that lets
the app open with no connection: it ends when that member signs out, or when their session would have
expired, but until then a device already holding their downloads can still read them. Signing them out
everywhere ends it on the next occasion that device reaches the server.

**Sources:** every source and the ways to add one, from section 7. Its **Add sources** also holds **Import a
list**, for moving a library over from another app. It is one path: import a list → review the matches → add.
Pressing it opens the import page (`/admin/import/`) — as do **Import your library** on an empty Library or Home,
**Import a list** in the Library's header, and *import* typed in search (since v0.55.4) — which takes the list four
ways:

![Import and review matches](shots/admin-import.webp)

- **Mihon / Tachiyomi backup** — pick your `.tachibk` (or `.proto.gz`) file; a Suwayomi backup is the same file.
  Each entry's title, its source and its address on that source are read: the source to look the title up on that same source here,
  if you have it installed, and the address as the proof that a result there is that exact entry rather than
  a namesake. So are its tracker links, and which of its chapters are marked read (see *Mark chapters I've read*,
  below). The file never leaves your server, and no Mihon account is used.
- **MangaDex list** — paste the link to a **public** custom list. Private follows would need a MangaDex
  login, which Uchiyomi never asks for; make a list public and share that instead.
- **Paste titles** — one per line, from anywhere.
- **From your tracker** — the box above the intake lists every AniList, MyAnimeList or Kitsu account you
  have connected under **Profile → Connections → Progress tracking**; when none is, one line says so and links
  there, landing on that section. Pick the account, tick the lists to bring over — *Reading* and *Plan to
  read* are on by default, *Finished*, *On hold* and *Dropped* off — and **Load list** reads that account's
  manga list with the token you already gave it. What is read is each entry's id on the service, its titles
  and how far you got; the English title is searched on every source first and, only when it misses
  everywhere, the romaji and synonyms the service knows — except abbreviations (*AoT*, *SnK*, *MHA*), which
  are never used as search terms, because three letters are contained in almost any title. Light novels
  are skipped — every tracker keeps them on the "manga" list, and a novel would match its own adaptation —
  and the done line counts them (*· {n} novels skipped*). Up to 2,000 entries are read (since v0.105.0; 500 before),
  and a list with more than 500 titles not in your library works like a long backup, below: load it again once
  the first 500 are in. Both notes are kept on the batch, so a reload or *Open imports* shows them too. An entry
  a series here is already linked to — by you, by an earlier import or by the online check — is that series, even
  under another title: it reads *Already in your library* and is never added a second time (#410). Nothing is written to the tracker, and only your own
  connection is read, never another admin's. A token the service rejects switches that connection off and
  says so, exactly as a failed push does; a token that has merely lapsed is reported before the service is
  asked and the connection is left in place. Either way, reconnect under Profile and load again.

**Mark chapters I've read**, beside the library choice above the intake and on by default, brings your reading over
with the titles (since v0.108.0, #433): the chapters a backup has marked read, and every chapter up to how far your
tracker says you are, are marked read here for your account alone — on the titles you already have as soon as the
list is read, on the others when **Import selected** adds them. A chapter this server does not have yet is ticked on
its listing and becomes read when it lands. Nothing is marked unread, a chapter you already finished here keeps its
date, nothing is sent to your trackers, and streaks and reading stats do not count it, since you did not read it here.
Nor does the read-chapter cleanup take an imported read as a reason to delete a downloaded file. A series numbered by
posting order or by its chapter titles is left alone, since its numbers are not the other app's, and a file holding
several chapters is marked only once your tracker reaches the last of them. Each backup row says how far it was read
(*Read to ch. 57*), and the import says what it marked (*Marked 57 chapters read in 2 series.*).

**Start matching** looks every title up against your sources in the background — a backup entry is matched
on the source it came from first, when you have that source installed, and only a result whose catalogue
address is the backup's own counts as that exact entry; otherwise the usual title rules decide, and a title
none of them is confident about stays unmatched rather than being given the first thing the source
answered. One import looks up at most 500 titles; titles already in your library do not count toward them (they
are listed, skipped), so a longer list says how many come after them — *(first 500 not in your library kept; 312
more after them: import again for those)* — and once those are in, importing the same list again brings the next
ones. A title you skipped stays skipped the next time you import the same list (since v0.105.0, #410), so a list
does not have to be gone through twice; **Change** and picking a match for it un-skips it for good. Matching
a long list takes a few minutes, because each title is looked up on its source; you can
leave the page and come back (the batch is saved, and the intake card lists the **open imports** — every
one owned by your account — so none is lost when the tab closes). A batch a server restart
interrupted reads *Interrupted — resume* on that card and offers **Resume** when opened. **Discard** throws
the batch away at any point, and one that sits in review for 30 days is dropped on its own.

The review is the point. Every row shows the title you brought and, on a second line, the title it matched
(*→ {title}*, dimmed when the two are the same) with how confident the match is; **Change** opens a manual
search, its results in one sideways-scrolling rail per source so you can see which provider a pick would
come from, with the cover, title and chapter count of the current pick beside whatever you tap next — and each
one's author when supplied, status, first genres and description (two lines; **More** opens the rest) — so a mismatch is visible
before you commit to it, even between two titles a few letters apart — or **Skip this one** drops the
title. A tracker row that was found under one of its other names says *matched under its other name*, dimmed,
so the second name is in view before you commit; a pick you make by hand drops the note, since it explained a
match that is no longer there. Rows already in your library default to skipped, visibly, and can be un-skipped;
on a tracker import they read *Already in your library — linked for progress sync*, because the link to your
tracker entry is made at intake, before the review, for the titles you already hold — for an established
library that is most of the list, and the part that matters for sync. A title you deleted earlier does not
count as held: it resolves like any other, and importing it puts the same series back, as adding it would.
Search keeps asking slower sources until they answer. Each rail keeps up to 100 results from a source's first
answer; on sources that support search pages, **More** asks for the next page for that source alone. The same
search and paging controls are available in **Sources & translations → Add more sources…**, with the selected
entry's author, status, genres and description available before attaching it.
A list your library already held in full has nothing to review and closes as done at once; its done card
then counts *· {n} linked for progress sync* and each such row reads *{title} — linked for progress sync*,
so it never looks as if nothing happened. **Needs attention** filters to what wants a
look: anything unmatched, every *possible match*, and a *close match* that only contains your title where
the two names differ by more than an edition tag such as *(Official)* or *Colored* — or where the longer
name looks like a season, part, novel or spin-off of the shorter one, *Solo Leveling: Ragnarok* for *Solo
Leveling*, which is a different work under a familiar name. **Hide already imported** hides the rows of titles
your library holds, those it held before the import and those the import has added. State and source filters can
show just unresolved titles or a particular provider; counts describe the rows in view. Match notes distinguish an
exact alternate title, a weak suggestion and an ambiguous result. Ambiguous matches stay available for review.

Nothing is added until you check some rows and press **Import selected — {n}**. **Select all** marks eligible rows in the current
filters; **Select ready to import** marks visible ready rows. **Skip selected** saves a skip for the selected
visible rows; skipped rows can be brought back with **Change**. On a backup, **Select all “same source as before”** marks only the exact pairs, each
entry found on its own extension at the address the backup stored. Every import here is a *Nothing yet* add — the title lands in your library with its
listing and no chapter downloaded — so a few hundred titles is a few minutes of look-ups, not hours of
fetching; new chapters arrive the normal way through auto-update, or fetch older ones by hand from each
series page. Each row then says what happened: *Added to your library*; *Already in your library* when the
library already held the title, under whatever spelling; or, in words rather than a code, why the add did
not go through. Rows already imported are never re-added, so fixing the leftovers with **Change** and
pressing **Import selected** again only picks up what is newly ready — and once nothing is left, every row
imported or skipped, the batch is done and drops off the open-imports list by itself.

A title that came from a tracker is linked to its entry there the moment it is added — the ones you already
held were linked at intake — so the first chapter you finish syncs without a visit to the series page. The
link, and the floor below, belong to the account that imported the list: saved batches and candidates are
account-owned, and another admin cannot open or run your import. And that first chapter never
rewinds your tracker: the import records how far the tracker already says you are in each series, for the
account whose list was read, and a chapter finished at or below that is skipped quietly — nothing is sent
and nothing is marked as an error, the tracker is simply ahead, or already there. Once you pass it a push
goes out as usual. Every **Load list** takes the tracker's current number for each entry, whatever stood
there before, so a correction you made on the tracker itself is taken by loading the list again; nothing
is ever lowered on the tracker by this app on its own. See section 10.

Large imports retain their remaining entries on the server. Once a batch is done, **Continue with next batch**
opens the next part; reloading or pressing again does not create duplicate continuations. Each batch preserves its
destination. The shared/private picker is a default: tracker or backup entries marked private use your private
library even in a mixed batch. Existing shared and private copies stay independent. Supported tracker identifiers
and imported progress floors are kept; the import does not send a lower progress number back to a tracker.
Skip decisions apply to your account and destination. Historic skip records without a verifiable owner and scope
are retained without assigning them to everyone's new imports.

The unreviewed import — search your sources for each title and add the first good match directly — is no
longer offered on the page; it survives as `POST /api/admin/import` for scripts (see
[api.md](api.md)), and it is paced on purpose: a big import must not hammer the sites you're pulling from
and get your server blocked.

**Tasks:** run the **library scan**, **check-for-new-chapters** or **extension updates** on demand, and see
when each last ran and what it did. Extension updates run every 6 hours on their own and can be switched
off under **Admin → Settings → Maintenance**; see [extensions.md](extensions.md). The nightly backup's
hour is shown here and changed there. **Verify chapter files** is the one task that never
runs by itself: it is the repair for a database restored without its chapter files, and section 12 says
when to run it and what it will not do. Like the sweep, it starts in the background and its line shows what
it found when it is done. **Rescan everything** (since v0.55.4) is its counterpart for a library you built by hand:
*Library maintenance* above says what it shows before it changes anything, and what it never does.

**Check online matches** (since v0.55.7) holds the AniList links, covers and banners matched by title before v0.55.7 to
the rule *Cover and banner* (section 4) describes: a link to another work is removed, and a cover or banner of another
work is cleared. It runs by itself a couple of minutes after the server starts, and then every 6 hours on anything not
checked yet; **Run now** checks everything again. A link you made by importing your list, a picture you chose and a
source's own cover are never touched. Its line says how many it checked and how many were another work, for example
*194 matches checked, 7 removed as another work*, and **Admin → People → Activity** names them.

**Repair library** is the nightly that fixes what Health used to only report (the Health section above lists
what it does and the two things it never does). Its schedule reads *every 24h · never during a chapter
sweep*, or *switched off · on demand* when **Admin → Settings → Maintenance → Repair the library nightly** is
set to *Off* — and *Run now* works either way, because nothing it does deletes, merges or renumbers anything. Like
the sweep it is detached, so the message only says it started; its line shows what it did when it is done and
keeps it across restarts, for example: *2000 page counts stamped, 28625 still to count · short: 3 replaced,
5 confirmed, 12 left unchanged · gaps: 5 series, 2 followed a new source, 9 chapters fetched · 41 failures reset ·
solver reset, 4 sources unblocked · took 4 min*. A run that was stopped says so before its counts (*stopped for
a restart*, *stopped: free space on the download disk is below the minimum*), and a nightly that was switched off
reads *switched off*.

Since v0.49.0 that line is always the last **full** run — the nightly, or *Run now* here — marked *(nightly)* or
*(run by hand)*. A fix pressed on one Health row used to replace it (and, after a restart, move the nightly's
schedule); now it is under **Latest one-off fix** beneath the line, which leads to Health's *Recent repairs*, where
every run is kept. The row also says when the next nightly is due and, while a repair runs, its step with a
ticking clock. A *Retry now* on one source says there what the re-check itself did, which the nightly never has
to — *· 4 failures reset · 3 series re-checked, 2 chapters added*, and *, 5 still could not be saved* when they
failed again.

The repair and **check for new chapters** refuse each other by name: pressing one while the other is going
says *A chapter sweep is running — try again in a few minutes* or *The library repair is running — try again
in a few minutes*, rather than a bare *Already running* that would read as the task you just pressed being
stuck.

**Activity:** the audit feed, every login (success and failure), user change, settings change, source action.

**Sessions:** every active session across all users, with one-click revoke.

![Settings](shots/admin-settings.webp)

**Settings** (`/admin/?tab=Settings`) is five categories (since v0.86.0), with a box above them that finds any setting
by name; on a phone the categories are a list, and a tap opens one. **Server**: the server name, an **Open
registration** switch (let anyone sign up: the sign-in screen then offers *Create an account*, section 2), **When
someone signs up** (what a new member starts with, set on Members), **Check for updates** and the anonymous **install
count**, each of the last two with a fold (*How this works* / *What is sent, once a day*) that spells out exactly what
leaves the server, and **Translate pages**. **Series & chapters**: **Notice chapters** and the **18+ filter** (each a row
that opens its own editor), **Show deleted chapters as ghosts**, and what is looked up online — **Fill in missing
details**, **Borrow chapter names from other sources** and **Match Discover titles online**; **Show missing chapters in
Mihon** is under *More options*. **Downloads**: the **Library update interval** (how often followed series are asked
for new chapters), **Finish downloads on their own** (on by default, the one switch for everything automatic about
downloads, described in section 4), the **Source order**, the **Scanlation groups** — **Blocked groups**, which apply to
every series, a **Default priority** for series that have no ranking of their own, the **Patience (days)** before a
chapter is taken from a group lower down the list (see *Sources & translations* in section 4), and **Upgrade chapters to
a preferred group** — the **Slow archive**, **MangaDex languages** (a link to Sources), and **Delete read chapters** with
its **Wait (days)**, below. **Smart update checks** (since v0.61.0, off by default: the scheduled check asks a series
that has been quiet for a long time less often, at least every three days, and every series at the normal rate while
its next chapter is due by the release radar; *Check now* and everything you start yourself always ask at once) and
**Leading zeros in chapter file names** (section 3) are under *More options*. **Maintenance**: the **Nightly backup** — *Off*, or the time it runs — and **Backups to keep** (section 12
has both), **Repair the library nightly** — *Off*, *Safe repair* or *Fix everything* — the job described under *Health*
above, and, when the extension engine is configured, **Update extensions automatically** and its check interval.
**Notifications** (since v0.43.0): where new chapters and server problems are sent besides this browser — see the next
section. Switches and menus save the moment they change; text and number fields save when you leave them or press
Enter, and each row says *Saved* beside itself. Only the scanlation groups have a Save button (**Save scanlator
defaults**, at the bottom of their editor), because a half-typed list is not something to save on every keystroke.

### Notice chapters

Many sources post announcements for readers (a hiatus, a season break, a schedule change) as a short chapter
numbered after the latest one with a fraction: **100.5**, often a page or two. **Admin → Settings → Notice
chapters** has one switch per series type: **Manga**, **Manhwa**, **Manhua**, **Webtoon**, **Comic** and
**Unknown / other**. All are off by default. For a type that is switched on, every chapter numbered like 12.5
that has **3 pages or fewer** is hidden:

- **Everywhere you read.** It is hidden from the chapter list, the reader's next and previous, Continue Reading,
  Updates, history, bookmarks, OPDS, offline downloads and the Komga-compatible API that the Mihon extension
  reads. It applies to everyone, admins included.
- **From the counts.** It is not counted in chapter totals or unread badges, in Mihon's *read up to* and
  *Completed*, or in what AniList, MyAnimeList and Kitsu are told. An unread 100.5 therefore no longer keeps a
  series you have read to the end from being finished.
- **From downloads.** Neither the updater nor the slow archive downloads one its sources list as 3 pages or
  fewer, and those are not counted as missing.

**Only short ones.** With **Only hide short ones (3 pages or fewer)** on, the default, a chapter numbered with a
fraction is a notice only when its page count is known and is 3 or fewer: its own pages once it is on this server and counted, else the page count its sources list (MangaDex lists
one; most sites do not). A longer one is a chapter posted in parts (78.1 … 78.9) and stays, and so does one whose
length nobody knows yet. A file holding a range of chapters (`Chapter 12.5-13.cbz`, see *How a chapter's number is
read*) is never a notice, however short. A chapter's pages are counted the first time anyone opens it, and the nightly repair
counts the rest, so a notice from a site that lists no page counts is downloaded, shown until it is counted, and
hidden from then on.

**Or every x.5** (since v0.55.3, #147). Switch **Only hide short ones** off and every chapter numbered like 12.5 of
the types switched on is hidden, whatever its length — including real chapters a site split into parts (78.1 …
78.9), and the updater downloads none of them while they are hidden. A file holding a range of chapters is still
never hidden. Switching it back on shows the longer ones again on the next page load, and the next check fetches
any never downloaded. The series' own switch in **Sources & translations** says which of the two it hides.

Nothing is deleted. Switching a type off shows its notice chapters again on the next page load, with no
rescan. Any that were never downloaded are fetched at the next check. **Updates** keeps counting only what came
since you last looked: switching a type on does not swallow a favourite's next chapter, switching it off does
not announce its old notices as new, and a notice stops being new once its pages are counted.

**Which type a series is** is worked out from, most trusted first:

1. A genre naming its origin (Manhwa, Manhua, Comic, Japanese).
2. The followed source: MangaDex's original language.
3. AniList's country of origin.
4. A Webtoon genre with none of the above.

A series tagged both Manhwa and Webtoon is a manhwa. Genres that name several origins at once (some sites copy
their whole genre menu, Manga, Manhwa and Manhua, onto every title) say nothing, and neither does Manga on its
own, which many sites file everything under: the source and AniList decide those. A series nothing speaks for is **Unknown / other**. You
can set the type by hand under **Series type** in *Edit details* → **Reading**.

**One series** can override its type's switch with **Hide notice chapters** in its **Sources & translations**
sheet. The sheet also says how many chapters that hides right now, and **Use the server default** puts the
series back under its type's switch. Use this for a series whose short x.5 chapters are real content (a
webtoon whose parts are a few long strips each), or to hide one series' notices while its type's switch is off.

### Notifications

**Admin → Settings → Notifications** sends new chapters and server problems somewhere other than a browser:
a webhook, Home Assistant, ntfy or Discord. Each device's own web push stays where it was, under **Profile →
Settings → This device**. **Add** opens a dialog that asks for exactly what the kind needs:

- **Webhook** — an address that receives a JSON `POST` with `event`, `title`, `message`, `count` and `series`
  (each with its `id`, `title` and how many chapters were `added`). An optional token is sent as
  `Authorization: Bearer …`. This is also the way to Telegram, email or anything else: point it at a bridge
  such as n8n, Node-RED or Apprise.
- **Home Assistant** — the address of your Home Assistant (for example `http://homeassistant.local:8123`), a
  **long-lived access token** (your Home Assistant profile → *Security* → *Long-lived access tokens*) and the
  notify service to call, as `notify.<service>` — for example `notify.mobile_app_your_phone`. Lower-case
  letters, digits and `_` only, as `domain.service`. The title and the message are sent to
  `/api/services/<domain>/<service>` on that address — only the address part of what you typed is used; the
  path is always built from the checked service name, never pasted together from text.
- **ntfy** — a server (leave it blank for ntfy.sh), a topic of 1–64 letters, digits, `-` or `_`, and a token
  if your server needs one. The title travels in ntfy's *Title* header. On a public server the topic works like
  a password: pick one nobody would guess.
- **Discord** — the channel's webhook address, from *Server Settings → Integrations → Webhooks → Copy Webhook
  URL*. The address is the password, so it is never shown again. `@everyone` and every other mention are
  switched off, so a series title cannot ping a server.

Telegram and email are not offered: Telegram needs a chat id found by hand and puts its bot token in the URL,
and email means another dependency and a mail server's worth of settings to get right. The webhook reaches
both through a bridge.

For each target you choose what it hears — **New chapters** and/or **Server problems** (a source refusing
this server, the Cloudflare solver, extensions: the notices admins also get as web push, and they arrive even
when web push is not configured) — and **who it is for**: the whole server, or one person, who then hears
only about their own favourites, and about server problems only if they are an admin. **Include 18+ series**
is off by default: titles from libraries rated 18+ are left out of the digest unless you tick it, the way an
OPDS link and an API token have their own *Include 18+ content* (the web app's *Show 18+* button lives in
the browser, so a target carries its own choice). A target aimed at a person is bounded by that person's own
libraries and age limit whatever the box says — those are permissions, not a reveal — so it never names a
series they could not open themselves.

**Only your next chapter.** **Profile → Settings → Notifications → Only tell me about my next chapter** (off by default,
saved to your account) quiets the favourites you are behind on. A new chapter then notifies you, by web push and in a
message sent to you by a target aimed at you, only when it is the chapter the series page's reading button would open
for you: you are caught up, or the only thing between you and it is other chapters that arrived with it. With an older
unread chapter after the last one you finished, or a chapter you are half way through, the new one is behind it and
stays quiet (it still appears under Updates and in the series). A series' message to a target aimed at the whole server
is not filtered, since no one reader's place applies to it.

**The digest.** After each library update — the scheduled sweep, or **Run now** on it under **Admin →
Tasks** — every target gets **one** message for the whole update, never one per chapter, and none when
nothing new arrived. A series' own *Check now* sends nothing, since its result is already on your screen.
The default message is *{count} new chapters in {series}* (*1 new chapter in Solo Leveling*, *12 new chapters
in 4 series*); the **Message** box changes it, with a live preview underneath. `{count}` is the number of
chapters, `{series}` the one title or *3 series*, and `{list}` up to ten titles and then *…and N more*. A
placeholder it does not know is left as you typed it, so a typo shows in the preview. The message is sent
as written — English by default — so write your own to change the language. Its title is the server's name.

**The rules that keep it safe**, in plain words:

- **Addresses on your own network work**, on purpose — `192.168.x.x`, `10.x.x.x`, `homeassistant.local`.
- Only `http` and `https`, and no `user:password@` inside an address.
- **Cloud-metadata addresses are refused** — `169.254.x.x` and the other addresses a cloud host uses to hand
  out its own credentials — when you save a target **and** every time something is sent, whatever the name
  resolves to at that moment.
- **A redirect is never followed.** A target that answers with one has failed, and the address it pointed at
  is never contacted.
- This server's own address and port are refused, so a target cannot loop back into Uchiyomi.
- A target that does not answer within 10 seconds has failed. A network error, a *slow down* (429) or a
  server error (5xx) is tried once more, 30 seconds later; any other refusal is not.
- **Addresses and tokens are stored encrypted** and never shown again: the list shows only the scheme and
  host (for example `https://discord.com/…`), and **Edit** leaves those boxes empty — type a new one to
  replace it, leave it blank to keep the stored one — but **a new address needs its token (and, for ntfy, its
  topic) typed again**: a stored credential never follows an address to another host, which would hand that
  host a secret this panel promises never to show. Correcting the path on the same host keeps the token.
  They are never written to the log or the Activity feed.
  If the server's `JWT_SECRET` changes (a lost `/config`, say), a target stops and says *The stored address and
  token could not be read — enter them again* rather than sending without its token.

**Send a test** on a target's row sends one test message to that saved target — only a saved one, never an
address typed into the request — at most five times a minute per admin, and says how it went in a short
sentence (*Delivered*, *The target refused the token (401/403)*, *The target answered with a redirect, which
is never followed*…), never with what the target itself answered. A failed test is shown on the row but does
not count towards switching off. After **ten failed deliveries in a row** a target switches itself off and
the admins are told once; fix it, then switch it back on, which gives it ten fresh tries. The row always
shows its last result.

---

## 9. Security: 2FA, sessions, password

![Profile](shots/profile-security.webp)

In **Profile → Account** (`/profile/?tab=Account`; every user has this):

- **Signed in as:** who you are, and **Change password** — it requires your current password, and changing it
  signs out your other devices (**Update password** is the button; a wrong current password is said inline).
- **Single sign-on** (since v0.63.0, when the server has a provider): *Link to …* takes you to the provider and links
  the identity you sign in with there to this account, so you can sign in with either. One identity links one account.
  On a server that signs in through its provider only, there is no password and no two-factor here: the provider has
  both.
- **Passkeys** let you sign in without typing your password. Select **Add passkey** in a supported browser
  at the server's configured HTTPS address or in the [iPhone or iPad app](IOS.md#add-a-passkey-while-signed-in).
  The app opens that address in a system sheet and keeps your reader session open. If asked, sign in with
  the same password-enabled account, even if you usually open a profile from home.
  Give the passkey a name, confirm your password and any second factor, then select **Add passkey**.
  Follow the prompt on your device. If you cancel, use a fresh two-factor code on your next attempt.
  You can add more than one passkey. The list shows when you added each key and last used it.
  If the list can't refresh, it stays read-only. Once you're connected, select **Try again** to update it.
  To revoke a key, select **Remove** beside it and confirm with your password and any second factor.
  If your app version lacks **Remove**, use the same Account page in a browser. Delete the saved copy from
  your password manager separately. Revoke any sessions on a lost device under **Active sessions**.
  Changing your own password keeps your passkeys. A password reset by an admin or profile manager, or
  removal of the account password, revokes all of them.
- **Two-factor authentication:** tap **Set up 2FA**, scan the QR with any authenticator app (Google
  Authenticator, Authy, 1Password…), enter a code to enable, and **save your recovery codes** (shown once).
  After that, logins ask for the 6-digit code. Disable it anytime by confirming your password.
- **Active sessions:** see every device you're signed in on (with IP + last-active), revoke any one, or
  **Log out others** in a single click.
- **Sign out:** this device only; other devices stay signed in. The same row is at the foot of your profile's list.

API tokens, progress trackers and the OPDS link are not here any more: they are on **Profile → Connections**.

Five wrong passwords for one username from one address pause sign-in for that name from that address for 15 minutes
(since v0.78.1); a stranger guessing can no longer lock your account for everyone, and you can still sign in from
anywhere else. Five wrong two-factor codes, or five wrong current passwords behind a signed-in session, still lock the
account for 15 minutes. Every sign-in is recorded in the admin audit feed.

---

### Private libraries

**Profile → General → Privacy → Add to my private library by default** sets this account's default; it starts off.
The shared/private choice also appears when adding a series, uploading a new series or starting an import.
Private copies use their own files and identities, so adding privately does not take over a shared copy.
Accounts' age limits and download/upload permissions still apply. Private additions require the built-in library
backend; delegated Komga storage does not support them. The server operator can also set `PRIVATE_LIBRARIES=off`,
which hides the choice and refuses new private copies while existing ones stay.

Only the owner can browse a private copy through the app, images, OPDS or content APIs. An admin's normal content
requests follow the same rule. **My private copies → Manage** lets the owner pause updates, remove a copy while
keeping files and progress, or restore it. Permanently deleting eligible removed copies requires typing their title;
that operation is available only for never-shared copies whose files can safely be removed.

A private copy's series page offers an explicit visibility change when its storage permits it. Sharing asks for a
shared destination and confirmation; it keeps the series and files rather than merging with another copy. Historical
private reading activity stays private after sharing or deleting a title. Private AniList entries remain private,
and private writes to trackers that cannot enforce privacy are suppressed.

Changing accounts or signing out loads the app afresh. Pending uploads, imports and offline activity keep their
original owner; saved downloads are not transferred to the next account. Browser notifications display detailed
content only for their addressed account. A browser worker from an older version receives generic notification
text until you reopen the updated app.

This protects accounts from one another in the application. Your server operator still controls the database,
files and backups. **Do not downgrade this database to a version before v0.107.0:** those versions do not enforce
these privacy columns. Keep a backup before upgrading and use a forward fix if an upgrade needs repair.

### API tokens

A normal sign-in expires every 15 minutes, which is fine for a browser and useless for a script. Under
**Profile → Connections → API tokens → New token** (the form opens inline under the section's heading) you can create a
long-lived token instead, scoped to **read**, **write** or **admin**, with an optional expiry. The token is shown once, so copy it then, and you can revoke it at any time.
**Include 18+ content** (since v0.38.0, named *Include 18+ libraries* before v0.46.0; off by default) decides
whether the Komga-compatible API — Mihon's Komga extension, section 7 — lists your 18+ libraries, and the
series the admin's 18+ filter hides, to that token, since that app has no reveal button of
its own; the list marks such a token *18+*. Your age limit still applies whatever the box says, and the web
app is unaffected.

Scopes only ever restrict: a read-only token gets a 403 on anything that changes data, and an admin-scoped
token on a non-admin account still can't reach the admin API. See [docs/api.md](api.md) for the endpoints.

![API tokens](shots/crop-tokens.webp)

### KOReader and other external readers

Under **Profile → Connections → External reader progress**, use the KOReader sync address shown there
(`https://your-server/api/v1/kosync`) as KOReader's custom progress-sync server. Create a read/write API token;
use that token as the sync user name, with a nonempty password. Token expiry, revocation, library access and age
limits are checked for each sync request. A read-only token can fetch a position but cannot update it.

Use the original file downloaded from Uchiyomi: KOReader's partial-file MD5 must match. Newly scanned files are
hashed locally in bounded background batches, so a new file may need a later explicit retry. Unknown or ambiguous
hashes are refused rather than attached to a guessed book. Fixed-page files retain their page position; EPUB
locations remain opaque, and only explicit whole-file completion completes an EPUB archive.

Two separate switches start off:

- **Count completed chapters from other apps** includes small, newly reported explicit completions from KOReader and the Komga API,
  and chapters read over OPDS page streaming (the next switch), in your personal chapter totals. Initial linking, bulk
  reports and retries do not count as new reading. These counts add no minutes, sessions, streaks, badges or household
  leaderboard activity.
- **Track reading from OPDS page streaming** (named *Remember estimated OPDS positions* in v0.107.0; since v0.108.0,
  [#377](https://github.com/AngeloSha/uchiyomi/issues/377), it also counts chapters read) is for readers that read a
  chapter page by page over OPDS rather than downloading it: Panels, Chunky, KOReader's OPDS browser. Uchiyomi
  remembers the page you reach, and the OPDS feed offers it as where you stopped wherever you have no other place in
  that chapter. A chapter you page through to the end counts as read, here and on your trackers, when its last page
  comes in a sitting (pages with no break of six hours) that reached at least half the chapter's pages going forward
  and began at least 20 seconds before, or half a second a page before in a long chapter. So a reader that loads the
  whole chapter at once, a jump to the last page, or a strip of thumbnails (pages asked for narrower than 600 pixels)
  does not count, and a reader that loads a few pages ahead may count a chapter a few pages early. The pages before the
  end only move your place, never back. Reading a finished chapter again changes nothing, and a chapter counted this
  way keeps its file from *Delete read chapters* (section 8) until you read it here or in KOReader, or mark it read.

Incognito keeps only your private position and suppresses reading events and tracker updates across readers.
These server features require the built-in library backend.

### On a dashboard (Homepage)

[Homepage](https://gethomepage.dev)'s own **Komga** widget works with Uchiyomi (since v0.61.2,
[#204](https://github.com/AngeloSha/uchiyomi/issues/204)). It shows your libraries, series and chapters, with
nothing to map. Make a **read** token above and give it to the widget:

```yaml
- Uchiyomi:
    href: https://manga.example.com
    widget:
      type: komga
      url: http://192.168.1.10:8080   # the address you open Uchiyomi at
      key: uy_your_read_token
```

Leave out `version`: Uchiyomi answers the Komga API that Homepage's default version expects. The tile counts what
the token's account may see: its libraries, its age limit, and 18+ titles only if the token includes them.

For your own tiles, `GET /api/admin/stats` with an **admin** token answers `seriesTotal` and `booksTotal` (every
chapter) as plain numbers, which Homepage's **Custom API** widget can show:

```yaml
    widget:
      type: customapi
      url: http://192.168.1.10:8080/api/admin/stats
      headers:
        Authorization: Bearer uy_your_admin_token
      mappings:
        - { field: seriesTotal, label: Series, format: number }
        - { field: booksTotal, label: Chapters, format: number }
```

Uchiyomi does not record volumes, so there is no volume count.

## 10. Tracking: AniList, MyAnimeList, Kitsu and MangaUpdates

Connect your AniList account once under **Profile → Connections → Progress tracking** (tap **Connect** on the
AniList row and the token field opens under it) and finishing a chapter here updates your AniList list on its own.

**Getting the token** (since v0.61.0, [#190](https://github.com/AngeloSha/uchiyomi/issues/190)): tap **Get a token
from AniList**, approve Uchiyomi on AniList's page, and AniList shows you a token: copy all of it and paste it into
the field. That page belongs to Uchiyomi's own public AniList client, so there is nothing to register and no secret
anywhere. The token lasts a year, and the row warns you a month before it runs out. Pasting the whole address of
AniList's page works too: the token is taken out of it. (AniList's developer settings show a client ID and a secret,
never a token; paste either and the row says that is what it is.) MyAnimeList and Kitsu show no token on any page:
their rows link to the steps below.

If Connect fails, the row says why: the service turned the token down, the server could not reach the service, or
the service refused the request for another reason (a block, a rate limit, an outage). The last two are not about
your token, so try again later rather than getting a new one. **Test connection** on a connected row asks the
service whether the saved token still works and says what it answered; it changes nothing.

When one of **your** connections needs a new token (the service rejected the saved one, it has lapsed, or it can no
longer be read) a line above every page says so, to you and not to anyone else, with a **Reconnect** link to the row and
**Not now**, which keeps it away until a connection breaks in another way; it goes when the connection is sound again,
and is not shown on Profile itself. A rate limit or the service being down is not such a case: the row says what
happened, and the next sync tries again. Anything that reads your own list is offered only on a working connection: the
import's *From your tracker* box lists only those, and says to reconnect when the one you had needs a new token. Public
AniList information (ratings, related titles, art) needs no connection and is not affected.

Progress is the highest chapter you have **finished**,
so re-reading an old chapter never rewinds your list, and AniList being slow or down can never delay or block
your reading. If the service rejects your token, Uchiyomi disables the connection and says so on the row
rather than failing silently; a token that has lapsed is noted on the row too, but the connection is left
in place until you paste a new one. A service that is blocking or rate-limiting the server is a sync
error to retry on the next chapter, never a verdict on the token, so it does not disconnect anything.

**AniList's pace** (since v0.73.0). AniList lets each server make a set number of requests a minute, and says how many
(90 normally, 30 when it is busy). Everything Uchiyomi asks AniList shares that one number: everyone's progress, the
ratings, art, Discover and filling in missing details. So the requests are spaced to stay under it, whoever makes them.
When AniList still asks the server to wait, a push waits as long as it asks and is sent again, so a connect's
*Push everything finished* goes slowly rather than giving up. Meanwhile the row says **Syncing slowly: AniList asks us
to wait**, which is not an error and clears itself with the next push that lands.
Disconnect at any time. MyAnimeList, Kitsu and MangaUpdates connect the same way, each on its own row with a token you
get yourself (the recipes are below; your password goes to the service only, never to Uchiyomi), and more than one can
be connected at once; each syncs on its own.

**Reading or Completed** (since v0.61.2, [#201](https://github.com/AngeloSha/uchiyomi/issues/201)). Before each
update Uchiyomi asks the tracker about the series and about your entry:

- The series moves to **Completed** only when the tracker says it has **ended** and you have reached its **last
  chapter**. Reading every chapter on this server is not enough: a series still coming out always has more to come.
- Otherwise it is **Reading**. A series you had planned, paused or dropped becomes Reading again when you finish a
  new chapter of it.
- A **re-read** stays a re-read.
- A series the tracker already has **at or past your chapter is left alone**, so the tracker never moves backwards.

Before v0.61.2 a series still coming out was marked Completed whenever you caught up with it. The next new chapter
you finish puts it back to Reading, or you can fix it on the tracker straight away.

Uchiyomi finds each series' AniList entry by itself, from the same lookup its art comes from, and since v0.55.7 only
an entry that carries the series' name (section 4, *Cover and banner*); a series it cannot match has no link, and
importing your list (below) links every title on it to its own entry.
MangaUpdates is linked only that way, by importing its list. It has no re-read mark, so a re-read cannot be told from a first read there, and its *ended* answer covers a series that was cancelled as well as one that finished.

**Plan to read when you add a series** (since v0.68.0, [#223](https://github.com/AngeloSha/uchiyomi/issues/223)).
Off unless you turn it on, at the foot of **Profile → Connections → Progress tracking**. Then a series you add to the
library goes on your trackers as **Plan to read** (AniList's *Planning*, MyAnimeList's *Plan to Read*, Kitsu's
*Want to Read*), as soon as Uchiyomi has matched it to its AniList entry:

- Only where your list has nothing for it yet. An entry you already have, in any state, is left exactly as it is.
- Only on a tracker the series is linked to. An add links it to AniList by itself; MyAnimeList and Kitsu links come
  from importing your list from them (below), so a series new to you usually reaches AniList.
- Only for you, the person who added it, and never while **Incognito reading** is on. Adding a series that is already
  in the library counts too; a series that arrives any other way (a library scan, an admin's import) is nobody's add.

**Bringing your list over.** The same connection reads in the other direction, once: on the import page
(section 8, *Sources → Import a list*) the *From your tracker* box loads the account's manga list — the
lists you tick — into the reviewed import, and every title that comes in, or that you already had, is linked
to its tracker entry, so the first chapter you finish syncs. The import also records how far the tracker
already says you are in each of those series, for the account whose list was read, and a chapter finished
at or below that number is skipped quietly — nothing sent, no error — because the tracker is simply ahead,
or already there; once you pass it, pushes resume. Loading the list again takes the tracker's current
number for every entry, higher or lower, which is how a correction made on the tracker reaches this app:
if you have since finished a chapter above the old mark here, the next one you finish pushes as usual. A
*not syncing* note the card picked up before that stays until the next chapter that pushes clears it.
Nothing is written to the tracker by the import. One thing the mark cannot see is status: a *Finished*
entry the tracker holds at chapter 0 gets no mark. Since v0.61.2 the push reads the entry first, so it stays
Completed when the series has ended, and only a series still coming out goes back to Reading.

**Chapters you marked read without downloading them** (since v0.43.0, section 4) reach a tracker only when an
admin has switched on **Show missing chapters in Mihon**, and only as part of an unbroken run of read chapters
from the start: chapters read to 12 plus a mark on chapter 1000 still send 12, because a number sent to a
tracker cannot be taken back there. Section 4, *Marking chapters you don't have as read*, has the whole rule.

**Recommended for you** (since v0.71.0, from [#248](https://github.com/AngeloSha/uchiyomi/pull/248)). With AniList or
MyAnimeList connected, and an account that may add series, **Discover** shows *Recommended for you* inside the wall: since v0.99.0 a band of its own right after the first row of covers, the top pick big (a row after the first two rows in v0.98.0, above the wall before; since v0.98.0 it also holds *Because you read*, section 6). For each of up to eight series from your AniList list and five from your MyAnimeList list it takes the service's
own readers' "if you liked this" suggestions. A series counts as a seed when you finished it, are reading it or have it
on hold, rated it 5/10 (three stars) or more, or did not rate it (an unrated one on hold does not count), and have read
it in earnest: a few chapters of an unfinished series say nothing about taste. Stars you give a series in Uchiyomi count
too, and win over the tracker's number, for a series you may open, in a library that looks things up on AniList, and
linked to its entry by a person or a confirmed match. Reading fades, so a series you last opened years ago pulls less than one you read
last week. A title several of your seeds point at ranks above one seed's pick, and the genres of what you rated high lift
a suggestion while the genres of what you rated two stars or less pull it down. Every card says which service it came
from and, under the title, *Because you read …*; a title both services suggest is one card naming both, and no seed
fills more than eight cards (five before v0.98.0). Left out: everything on any of your connected lists under any status (read, reading, on hold,
dropped or planned) and anything the library already holds. Light novels are never suggested, and neither is adult work
while 18+ is hidden or your account is capped below 18 (a MyAnimeList suggestion whose age rating AniList cannot confirm
counts as adult), nor, while 18+ is hidden, a title in a genre the admin named as adult. The same goes for the series a
card names: an adults-only title on your own list is never named, or used, while it would not be shown to you. Nothing is shown until a tracker is connected, and the row is empty when nothing is left to suggest.
Tapping a card opens the same add dialog as Trending.

The services are asked as little as possible. Your list is read at most every 12 hours (one request per 500 AniList
entries, one per 1,000 MyAnimeList entries); what readers suggest after a title is asked once per title for the whole
server and kept for two weeks, so two people who both love Berserk cost one question; AniList is asked for all of a
person's seeds in one request; MyAnimeList is asked one title at a time, at most one every 1.5 seconds server-wide, with
a ceiling per hour. A service that refuses (a rate limit, an outage) is left alone for 10 to 45 minutes while the last
answer keeps showing. Reopening Discover, or several people opening it together, adds no requests. Disconnecting a
tracker, or signing in to a different account, forgets that list. Kitsu's list is read for the exclusion, but Kitsu
offers no suggestions.

![AniList sync](shots/crop-anilist.webp)

### Getting a MyAnimeList token

MyAnimeList hands out tokens only through its API, to an app of your own (OAuth 2 with PKCE). Once a month or so:

1. Sign in at [myanimelist.net/apiconfig](https://myanimelist.net/apiconfig) and **Create ID**. Choose **App Type:
   other**, which gets no client secret (none is needed), and any **App Redirect URL**: `http://localhost/oauth`
   is fine, nothing has to answer there. Fill in the rest and submit; the app's page shows its **Client ID**.
2. Make a verifier, a random string of 43 to 128 letters and digits, and print the approval link with it.
   MyAnimeList supports only PKCE's `plain` method, so the verifier is the challenge too:

   ```bash
   CLIENT_ID=your-client-id
   VERIFIER=$(openssl rand -hex 32)
   echo "https://myanimelist.net/v1/oauth2/authorize?response_type=code&client_id=$CLIENT_ID&code_challenge=$VERIFIER&code_challenge_method=plain&state=uchiyomi"
   ```

3. Open that link, sign in and **Allow**. The browser lands on your redirect URL (a page that does not load is
   fine) with `?code=…&state=uchiyomi` in the address bar. Copy the code: everything after `code=` up to `&state`.
4. Swap it for a token right away, in the same terminal:

   ```bash
   curl -s https://myanimelist.net/v1/oauth2/token \
     -d client_id="$CLIENT_ID" -d grant_type=authorization_code \
     -d code=PASTE_THE_CODE -d code_verifier="$VERIFIER"
   ```

   The answer is JSON: paste its `access_token` into the MyAnimeList row (pasting the whole answer works too). It
   lasts as long as `expires_in` says, in seconds: 31 days (2678400) at the time of writing. The row warns you
   before it runs out; then repeat steps 2 to 4.

### Getting a Kitsu token

Kitsu gives a token to its OAuth endpoint for your email (or profile name) and password, its documented *password
grant*. In a terminal (the password is read without being shown, so it stays out of your shell history):

```bash
printf 'Kitsu password: '; read -rs KITSU_PASSWORD; echo
curl -s https://kitsu.io/api/oauth/token \
  --data-urlencode grant_type=password \
  --data-urlencode username=you@example.com \
  --data-urlencode "password=$KITSU_PASSWORD"
```

Paste the answer's `access_token` into the Kitsu row (or the whole answer). It lasts 30 days (`expires_in`, in
seconds); run the command again for a new one. Your password goes to Kitsu only, never to Uchiyomi.

### Getting a MangaUpdates token

MangaUpdates gives a session token to its login API for your username and password. In a terminal (the password is
read without being shown, and `jq` writes the request, so a password with quotes or backslashes in it still arrives
whole):

```bash
printf 'MangaUpdates password: '; read -rs MU_PASSWORD; echo
jq -n --arg username 'your-name' --arg password "$MU_PASSWORD" '{$username, $password}' |
  curl -s -X PUT https://api.mangaupdates.com/v1/account/login \
    -H 'Content-Type: application/json' --data @-
```

Paste the answer's `session_token` (inside `context`) into the MangaUpdates row, or the whole answer. MangaUpdates does
not say when a session ends; when the row says the token no longer works, run the command again. Your password goes to
MangaUpdates only, never to Uchiyomi. Uchiyomi asks MangaUpdates at most once a second, whoever is asking.

## 11. Install as an app & offline

In compatible [iOS wrappers](IOS.md), the Duo uses the system side rail when available, with Uchiyomi's icons and your chosen accent colour. On the folded cover in landscape, the icons move to the top toolbar if there is no side rail. **More** opens secondary destinations. Navigation disappears while reading. Regular iPhones, browsers and Home Screen PWAs keep the web app's navigation.

Uchiyomi is a **PWA**. In your browser's menu choose **Install app** (or "Add to Home Screen" on mobile) to get a
standalone, full-screen app icon; **Profile → Settings → This device → Install Uchiyomi** offers the same, with the
steps for the browser you are in.

To read without a connection, tap **Offline** on a series (*Save all offline*): every chapter this device
doesn't have yet is saved. To save only some, open **More → Choose chapters to save offline** instead.
Choose the **Next** chapters starting at
your reading position, the **First** chapters from the beginning, **All unread** or **All chapters**.
Tap the number to edit it or use the plus and minus buttons. The two counts are remembered separately
on this device. **Choose chapters** opens a searchable checklist. The save button shows how many
new copies you'll get, skipping chapters that are already saved, queued or unavailable. You can
also use the arrow next to a chapter to save just that one.

While a save is running, the series' **Offline** key shows how many chapters have been saved. Tap the count or open the **Offline** tab to see
progress for the current chapter, bytes downloaded and the download speed. You can pause, resume
or cancel a download. **Retry remaining** picks up unfinished chapters after an error. Canceling
keeps the chapters already saved. Keep Uchiyomi open while downloading. If you close it, the queue
is saved for when you return to the same account on this device. Opened with no connection, the queue waits and
carries on once you're back online.

With **Keep favorites offline** on (**Profile → Settings → This device**), your favorites' next
unread chapters download automatically while you're online. **Sync now** checks them immediately.
A cover with a small ⌁ badge has something saved on this device.

On **Offline**, tap a series title to see its saved chapters in your preferred order. Each series starts
collapsed. Use **Continue** to resume your latest unfinished chapter or **Next** to open the next saved
chapter. Each row shows the saved page or **Finished** where available.

The chapter count and total size cover your saved copies on this device. Sizes count the saved
images and may take a moment to appear for earlier downloads.

Sort saved series by the latest save, size or title. Tap **Select** to choose whole series or
individual chapters. The action bar lets you select all chapters or just finished ones and review
the count before deleting copies from this device. Tap **Done** to return to reading.

Under **Profile → Settings → This device → Remove finished chapters**, choose **After reading**,
**After 24 hours** or **After 7 days** to clear copies automatically. The default is **Never**.
This applies to chapters you finish after enabling it for this account on this device. Uchiyomi
waits until you leave the reader in every tab and progress syncs. It also checks that the server
still has the same version of the chapter. If it can't verify the file or coordinate with other
tabs, the saved copy stays available for manual removal.

A partial chapter is saved offline with the same page positions as the server copy. Its placeholder page
and retry caption remain visible offline, so a missing page is never mistaken for a shorter,
complete chapter; syncing again after the server heals it replaces the placeholder.

In **Library → Series**, turn on **On this device** (there once this device holds a chapter) to see series with at least one saved chapter.
Search by title, use the same grid or list layout and sort by title, recent reading, chapter count
or unread count. Counts and progress refer to saved chapters. **Filters** stays in place but is
disabled until you turn off **On this device**. Your server filters are preserved.

**Show 18+** works offline using the server's last saved classification for each series. Open
Library while connected to refresh older downloads without fetching the pages again. Copies
without a saved classification stay visible until the server supplies one.

Open a filtered series to see its saved chapters. The same switch beside **Chapters** lets you
show the full list while connected. **Continue** and **Next** follow the saved reading sequence
while the filter is on. To save more chapters without turning off the filter, use
**More → Choose chapters to save offline**. The picker and **Save all offline** still use the full series.

When offline, you can still use the Series page to change the order,
browse chapters and resume reading. Actions that need the server are disabled. Missing covers
can use a page from a saved chapter.

**Manage downloads** opens **Offline**, where you can sync or remove copies. **Library → Downloads**
still shows what the server is fetching.

**Opening the app without a connection** shows Home with the saved account named in the banner.
**Keep reading** resumes an unfinished chapter or opens the next chapter saved on this device.
**Recently added** shows other saved series. Use **Open your downloads** to see all your copies.
When you reconnect, the regular Home shelves return and your reading progress syncs.
When you open Library offline it shows **On this device** by itself, and goes back to the full Library once you reconnect.

Private responses cannot enter the browser’s implicit caches, including an older worker’s image cache during an upgrade. Explicit offline downloads remain available only to their owner.

Downloads and queued reading stay bound to the account that started them. Switching accounts stops an
unfinished save or sync; completed downloads and that account’s pending reading remain available when
they sign back in. Older browser progress entries that contain no recorded account are retained locally
but are not sent automatically: Uchiyomi cannot safely guess who read them.

Two things worth knowing about that:

- **It lasts as long as your session would.** The device remembers who was signed in so it can find *your*
  downloads, and that memory expires exactly when the login itself would have (`REFRESH_TTL_DAYS`, 60 days by
  default). After that, opening offline asks you to sign in.
- **Signing out ends it immediately.** On a shared tablet this is the thing that matters: sign out and the
  next offline launch asks for a password and lists nothing, even though the files are still on the disk.
  They become readable again — without re-downloading — when that same account signs back in.

**Which devices this works on.** Everything, with one Apple-shaped exception. Chrome, Edge and Firefox — on
Windows, macOS, Linux and Android, phone, tablet or laptop — keep downloads and the offline session until you
sign out or the session expires; they only ever clear site data when the disk is genuinely short of space.

⚠️ **On iPhone, iPad and Safari on the Mac, add it to the Home Screen or the Dock.** Left as an ordinary
Safari tab, WebKit deletes *all* of a site's storage after seven days of not tapping on it — the downloaded
chapters and the offline session together — so a 60-day grace quietly becomes a seven-day one. Installing it
exempts the app from that, which is why "Add to Home Screen" is worth doing on Apple devices even if you like
using it in a tab. This applies to Chrome and Firefox on iOS too: they use WebKit underneath, and each one
keeps its own separate storage. Private / Incognito windows keep nothing at all once closed, anywhere.

---

## 12. Backups & restore

Uchiyomi backs itself up. Every night (03:00 by default) it writes a compressed dump of the database plus an
archive of your config to `/backups`, keeping the most recent 14 runs. You can also run it on demand from
**Admin → Settings → Maintenance → Backup database & config → Run now**, which shows the last run time and size. Whether it runs at
night, the hour and how many runs to keep are under **Admin → Settings → Maintenance** (below).

> Worth doing once, on any install: confirm the image can actually dump, rather than trusting the panel.
>
> ```
> docker compose exec uchiyomi pg_dump --version
> ```
>
> No output means it cannot, whatever the Tasks panel says. (v0.9.0 and v0.9.1 shipped without the Postgres
> client and wrote 20-byte backups while reporting success; the [changelog](../CHANGELOG.md) has the detail.)

**What's in a backup:** accounts and passwords, everyone's reading progress and history, favorites,
collections, ratings, the catalogue, your admin art overrides, and any custom sites you added.
**What isn't:** downloaded chapter files and the image cache — those are large and re-downloadable, so
including them would turn a 3 MB backup into a 70 GB one.

**Where they go.** By default a Docker volume. Point `BACKUP_PATH` at a host directory to put them somewhere
you control — ideally **a different physical disk than your Docker volumes**, so a failed drive doesn't take
the backups with it:

```
BACKUP_PATH=/mnt/backups/uchiyomi
```

The directory must be writable by uid `10002` (the app's user):
`docker run --rm -v /mnt/backups:/b alpine chown 10002:10002 /b/uchiyomi`

**Admin → Settings → Maintenance** has two rows for it:

- **Nightly backup** — *Off*, or the time it runs, local time (one menu since v0.86.0; on at 3:00 by default). Pick
  *Off* if you back up another way: nothing then runs at night and the Tasks row says *switched off · on demand*;
  **Run now** still makes a backup. The pending timer is re-armed as soon as you change the time, so the next run is
  at the new hour.
- **Backups to keep** (since v0.61.1, 1–365) — how many runs are kept. Saving a lower number deletes nothing at once:
  the oldest beyond it go after the next backup. The `BACKUP_KEEP` variable (default 14) is only where the field
  starts, until you save a number there.

Scripts can set the same things with `PATCH /api/admin/settings {"backupHour": 4, "backupKeep": 7, "backupEnabled": true}`;
the columns are `server_settings.backup_hour`, `backup_keep` and `backup_enabled`.

**A backup never includes the backup folder** (since v0.61.1), even when it is mapped inside the config folder —
`/backups` on `appdata/uchiyomi/config/backups`, say, or both on one folder. Before v0.61.1 that layout made each
backup carry every earlier one, so the folder grew exponentially whatever the number kept ([#199](https://github.com/AngeloSha/uchiyomi/issues/199)).
If yours grew like that, you can delete the old oversized runs yourself; the new ones are small again, and the
oversized ones also age out as new backups are kept.

**Backups are readable only by the app's user and its group** (since v0.77.1): each run's folder is `0750` from the
moment it is made and its files `0640`, because they hold the server's accounts and secrets. A job that copies them on
the host must run as that user or as a member of its group, or read them through the container with
`docker compose exec`, as the restore commands below do. Backups made before v0.77.1 are tightened at the next run.

### Restoring

Each backup folder is named by timestamp and holds `db.sql.gz` and `config.tar.gz`. The dump is plain SQL
written with `--clean --if-exists`, so any `psql` can restore it — no matching tool versions required — and
restoring it over a live database drops and recreates every table before loading, which is why the app
should be restarted straight after.

**Which database you have** decides the command: **Admin → Overview** says *embedded database* or *external
database* in its header line, and it is the same answer as "is `DATABASE_URL` set on the app container?"
(see [CONFIGURATION.md](CONFIGURATION.md#environment-variables)).

**The default install — the embedded database.** Postgres runs inside the `uchiyomi` container on a unix
socket, with no network listener and no password, so everything goes through `docker compose exec` on that
one container:

```bash
# restore last night's dump into the running database, then restart so the app sees it
docker compose exec -T uchiyomi sh -c 'gunzip -c /backups/20260819-030000/db.sql.gz' \
  | docker compose exec -T uchiyomi psql -q "postgres://yomi@/yomi?host=/run/postgresql"
docker compose restart uchiyomi

# a psql shell on it, for looking around
docker compose exec uchiyomi psql "postgres://yomi@/yomi?host=/run/postgresql"
```

To try a restore into a **scratch** database first — do this at least once, while nothing is on fire —
create one over the same socket, load the dump into it, look around, drop it:

```bash
docker compose exec uchiyomi createdb -h /run/postgresql -U yomi scratch
docker compose exec -T uchiyomi sh -c 'gunzip -c /backups/20260819-030000/db.sql.gz' \
  | docker compose exec -T uchiyomi psql -q "postgres://yomi@/scratch?host=/run/postgresql"
docker compose exec uchiyomi psql "postgres://yomi@/scratch?host=/run/postgresql" -c '\dt' -c 'select count(*) from lib_series'
docker compose exec uchiyomi dropdb -h /run/postgresql -U yomi scratch
```

**An external database** (`DATABASE_URL` set; the `docker-compose.external-db.yml` and split layouts, with
their `uchiyomi-db` container). The dump is still made by the app container; the database is the other one:

```bash
docker compose exec -T uchiyomi sh -c 'gunzip -c /backups/20260819-030000/db.sql.gz' \
  | docker compose exec -T uchiyomi-db psql -q -U yomi -d yomi
docker compose restart uchiyomi

# a psql shell on it
docker compose exec uchiyomi-db psql -U yomi -d yomi
```

Then, on either layout, restore the config files (custom sites, uploaded cover art, the JWT secret):

```
docker exec -i uchiyomi sh -c 'tar -xzf - -C /config' < config.tar.gz
```

Restart the app afterwards (`docker compose restart uchiyomi`). If you restore the database *without* the
config archive, any admin-uploaded cover art will be missing even though the database still references it.

> Container names above are the shipped install: one app container named `uchiyomi`, plus `uchiyomi-db` on
> the external-database layouts only. On the deprecated split layout the app container is `uchiyomi-bff`; if
> you cloned the repo and run the development stack, they are `yomi-bff` and `yomi-db`. Substitute
> accordingly. (The development stack also runs Postgres 15 rather than 16; the dumps are plain SQL, so they
> restore either way, but don't expect the two data directories to be interchangeable.)

> Test your restore at least once, into a scratch database, while nothing is on fire. An untested backup is
> a guess.

**After a database-only restore: Verify chapter files.** A backup holds the database and the config, never
the chapter files. A database restored onto a disk that does not have them all — a new disk, or one that lost
a folder — comes up with every chapter row intact and no bytes behind some of them, and nothing repairs that
by itself: the updater trusts the rows, so every such chapter reads *up to date* forever while the reader
cannot open it. Run **Admin → Settings → Maintenance → Verify chapter files**. It starts in the background — the toast says
so — and the Tasks line shows what it found when it is done (and keeps it across restarts): *one folder
looked unmounted and was left alone: /library-dl, 4000 checked, 312 missing, marked for the next sweep, 7
missing in a library you built by hand, not marked*. It looks for every chapter's file and marks the ones Uchiyomi
downloaded that are gone as *deleted from the server* — the row and everyone's reading history stay — and the next update sweep
(or *Fetch newest* on the Library page) downloads them again onto the same rows, so nobody's place moves.

- It marks only chapters Uchiyomi downloaded (under the download folder). Files missing from the read
  library are counted on the line and left alone: put the files back by hand or through the engine;
  Uchiyomi re-fetches only what it downloaded itself, because a re-fetch lands in the download folder and
  could not land on a read-library row.
- It never runs by itself — not at start-up, not on a schedule — because a volume that is not mounted looks
  exactly like a library with every file missing, and marking a whole library on a boot with the NAS still
  asleep would be the worst thing it could do.
- For the same reason, a folder (`/library` or `/library-dl`) with no file behind any of its chapters, or
  with more than 90 % of them missing, is reported as *looked unmounted and was left alone* with nothing
  marked under it — an empty folder is not proof of a mount, since the downloader creates folders while a
  share is down, and one stray download on a bare mount must not turn "unmounted" into "mark everything
  else". Check the mount and run it again. If the disk really is empty, add the series again from a source,
  or use *Fetch again* on the series page.
- Only a file that is not there counts as missing. One the server may not look at — a folder it has no
  permission to read, an I/O error from the NAS — is left as it is, and a folder where nothing could be looked
  at is reported as *looked unmounted*. Fix the permissions (or the share) and run it again.
- Chapters the read-chapter cleanup, *Delete from server* or *Delete files* removed are not touched by this:
  they were let go on purpose and are not fetched back.
- A chapter below a series' *latest N* floor — one you fetched through the fill dialog's *older* — comes back
  through *Fetch again* on the series page, not the sweep, which never reaches below the floor.

### Where your data lives and how to delete for good

Everything Uchiyomi knows lives in the database — accounts, progress, history, favourites, ratings, the
catalogue, art overrides, custom sites — and the chapter files live in your library folder and in Uchiyomi's
own downloads folder (`/library-dl`). The backup holds the first and not the second (section 12, above). Every
delete in the app is deliberately smaller than it sounds, so here is exactly what each one does:

- **Delete on the series page, and *Remove from library* on the Library page** hide the series. Nothing is
  erased: the chapter rows, the files, everyone's progress, favourites and ratings stay, the series sits in
  the Removed list on **Admin → Libraries**, and *Put back* restores it exactly as it was. Adding the same
  title again from a source revives the same series rather than making a second one — history and all —
  and since v0.42.0 it fetches only the chapters that are genuinely missing, never the ones still on disk.
- ***Delete from server* on a chapter, the read-chapter cleanup, and *Delete files* on a removed series**
  remove the bytes and keep the rows. Each row is marked *deleted from the server*, everyone's reading
  history on it survives, and the updater does not fetch it back on its own; *Fetch again* can, for the
  chapters Uchiyomi downloaded (under the download folder) — a file that lived in your read library is yours
  to put back by hand, and a chapter below a series' *latest N* floor comes back through *Fetch again* only,
  never the sweep. *Delete
  files* is admin-only, only after a remove, asks for the title, and refuses rather than half-applying when
  a folder that still holds its files is not writable (that is `PUID`/`PGID` unset — the refusal names the fix) or when the series has
  no chapter rows on any root (*That series has no files on disk*). On a mounted library it also marks
  chapters whose files were removed by hand (section 8), so a series deleted on the NAS can still reach
  *Forget*.
- **Merge** is one-way, and an absorbed series can neither be un-merged nor removed afterwards (section 8).
  Since v0.38.0 a merge also carries bookmarks and the tracker floor to the survivor.
- **Forget** (since v0.38.0) is the third step, after Remove and Delete files, and the only thing in
  Uchiyomi that erases a series from the database for good. It is offered on a Removed row on
  **Admin → Libraries** once no chapter row claims a file any more, asks for the title, and it takes
  everyone's history on that title with it: reading progress, reading events, bookmarks, notes, ratings,
  favourites, collection entries and tracker floors, for every member. Stats, streaks, the leaderboard and
  Wrapped change retroactively — a day whose only reads were on that series disappears from a streak. There
  is no Put back. It refuses, and says why and what to do, while the series is still in the library, while
  any chapter row still claims a file (*Delete files* first — on a mounted library that also marks the
  chapters whose files were removed by hand, section 8), while a root cannot be reached at all (mount it
  first: nothing in Uchiyomi marks a chapter it cannot see, so an unmounted share leaves every row live and
  the previous refusal is what stops it — chapters the verify task marked *missing* on a mounted share do
  not refuse), or while the folder still holds chapters under any root (a rescan would bring it back as a
  new series with no history; an empty folder does not count, since the scanner never turns one into a
  series). The typed title is compared the way it is drawn rather than byte for byte (section 8): curly
  quotes and dashes, an undecoded HTML entity, invisible characters and extra spaces all match what a
  keyboard produces, and a **Copy title** button sits beside the box. Case still matters. A series that absorbed others by merge takes those rows with it. History on chapters that moved
  to a merge survivor is kept under the survivor, never erased. Reading progress is still attached to the
  chapter row on purpose: this is the one place a delete takes a person's history, it says so in the dialog,
  and every other delete in this list keeps it.

## 13. Troubleshooting & FAQ

**The app loads but my library is empty.** Point `LIBRARY_PATH` at your manga and restart: it mounts read-only
at `/library`, and any folder layout is read. If it is still empty, check that your chapters are `.cbz`,
`.cbr` or folders of images, and that they sit no more than six directories below the library root (raise
`LIBRARY_MAX_DEPTH` if your collection is nested deeper than that). New or changed files are picked up by the scheduled
scan; you can also force a rescan from the admin panel, or restart the stack.

**I never set an admin password / can't sign in.** If no users exist yet, just open the app and the first-run
screen lets you create the admin. If an admin already exists, reset the password under
**Profile → Account → Signed in as → Change password**. The desktop app used on the computer itself has no
password at all — it signs itself in; if it says *Uchiyomi couldn't open your library*, see
[the desktop guide](DESKTOP.md#9-if-something-goes-wrong).

**The desktop app can't connect to my server.** Type the address exactly as you open it in a browser on that
computer, with `http://` in full if it is not https; the message under the field says what went wrong, and
[the desktop guide](DESKTOP.md#connecting) explains each one. A self-signed certificate is asked about once
([details](DESKTOP.md#a-server-with-a-self-signed-certificate)); a password prompt on a reverse proxy (Basic
Auth) is not supported by the app yet, while sign-in portals such as Authelia and single sign-on work.

**Add sources lists no extensions.** Uchiyomi ships none: add an extension repository first
([step by step](extensions.md#add-an-extension-repository--step-by-step)). In the desktop app on the computer
itself, download the extension engine first, from the top of **Admin → Sources**.

**A source/site won't add.** Paste the site's **base URL** (e.g. `https://example.com`), not a series page.
Uchiyomi auto-detects the engine (Madara, MangaThemesia, Manganato); Cloudflare-protected sites are handled
automatically by the bundled FlareSolverr. *Blocked by the site* or *Rate-limited* on a source's row means it
is in a cooldown — wait a bit, or try another source.

**The extension engine isn't answering, says Admin → Sources.** Its container is still starting (a minute or two
the first time), has stopped, or `SUWAYOMI_URL` names the wrong address. The tab shows what to check for your
platform, with the commands; **Check again** asks at once, and Uchiyomi asks by itself every 5 minutes, so the
extensions come back without a restart once the engine answers. *Extensions are turned off* means
`EXTENSION_ENGINE=0`; *No extension engine is set up* means `SUWAYOMI_URL` is empty. Series added through
extensions keep their chapters meanwhile. See [extensions.md](extensions.md#what-you-need-first-the-extension-engine).

**A source says *Failing*.** The word means a step of it failed the last time it was tested, or three times in a
row in normal use, within the last week: its row says which step, and its sheet's **Details** what went wrong.
**Test** it again; a pass at that step clears it. When it is gone for good, **Replace** moves its series to your
other sources ([section 7](#replace-a-source)). A test that keeps running out of time behind Cloudflare is not a failure;
raise `SOURCE_TEST_TIMEOUT_MS` (up to 120 s) if you want it to finish.

**A Webtoons series has a handful of chapters, each with dozens of versions.** Its source gives many different
posts one chapter number. Since v0.49.0 such a series is numbered by posting order instead (section 4, *Chapter
numbering*): one you add now is numbered as it is added, and one already in your library waits for an admin's
review on its page. The Webtoons extension's own *Use sequential chapter numbering*, under **Settings** in its sheet in
**Admin → Sources**, is the other way to the same numbers, and changing it asks for the same review.

**Chapters after a Q&A or another special are numbered higher than their titles say.** Its source counts every post as a chapter,
specials included (Tapas). Since v0.103.1 such a series is numbered by its chapter titles instead (section 4,
*Chapter numbering: when a source counts its specials as chapters*): a special stays in the list just after the
chapter before it (24.01), and one already in your library waits for an admin's review on its page.

**A series says *Chapter numbers need a review* and gets no new chapters.** That is on purpose: its files still
carry the source's old numbers, and a chapter fetched now would land under a number the plan is about to move. An
admin opens **Review renumbering** on the series page, checks the plan and applies it, or presses **Keep the
source's numbers**; either way the series updates again.

**The slow archive is not fetching anything.** Library → Downloads says why — under the covers when the whole
archive is waiting, and on a series' own sheet (tap its cover) otherwise: it is between chapters (at the default
pace about a quarter of an hour, now and then much longer), another download is using the same site, the site is
cooling down, asked for a slower pace within the hour or refused a chapter, a check or a repair is running, it is outside the hours
it may run (the server's local time), or the download disk is below its floor (**Admin → Settings → Downloads → Slow archive**).
After a restart its first look waits ten minutes.

**An extension source says `Cloudflare bypass currently disabled`.** The extension engine has no browser of its own
and has to be told about a FlareSolverr; the compose files set `FLARESOLVERR_ENABLED` and `FLARESOLVERR_URL` on its
container since v0.37.0, so `docker compose up -d` (which recreates the engine) is the fix. The admin *Test* button
and the Health page say the same, in these words: *The extension engine's own Cloudflare bypass is switched off. On
the Suwayomi engine's container (uchiyomi-suwayomi in the shipped compose files) set FLARESOLVERR_ENABLED=true and
FLARESOLVERR_URL to the same solver address Uchiyomi uses (http://uchiyomi-flaresolverr:8191 in the shipped files),
then recreate it. The v0.37.0 compose files already set both, so an upgrade that recreates the engine is the fix
there.* Since v0.49.0 **Admin → Sources** says so (since v0.53.0 in the *Cloudflare helper* cell of the engine's strip), and
**Connect** there — or on Health's
*Extension engine* row — points the engine at the solver Uchiyomi uses (`FLARESOLVERR_URL`) without restarting
anything. Running the engine yourself? That works too, or set both on that container — see
[CONFIGURATION.md](CONFIGURATION.md#environment-variables).

**A source says it answers, but takes longer than the time it is given.** The source is up but keeps taking longer
than `SOURCE_LATEST_TIMEOUT_MS` (8 s by default) to return its newest page. A site Uchiyomi reaches through the
Cloudflare solver gets `SOURCE_LATEST_SOLVER_TIMEOUT_MS` instead (45 s by default, since v0.59.0), and only a
source's first page counts as slow: a later page of the wall that takes its time is not held against it. Since v0.37.0 the *Test* button
and the daily source check report this too, not only Discover's health view. Raise the budget if the wait is
acceptable; otherwise the site itself, or the Cloudflare solver in front of it, is the slow part. Since v0.55.10 the
streak ends with the next answer in time, a Discover search's included, and Health stops listing a source a day after
anybody last waited on it.

**Scrolling stutters, or moving between pages feels slow, on this computer.** Turn on **Profile → Settings →
Appearance → Reduce effects** (since v0.43.0). It is the performance mode, and off by default, because the
look is deliberate: the animated background, the film grain and the vignette, the glass that blurs what
scrolls under it, momentum scrolling, covers that sharpen in. On a modest PC those are what a frame pays for —
measured in headless browsers on a 200-series library at 1440 px, switching it on took scrolling from about
40 to 60 frames a second in Chrome at a 4× CPU throttle, and from under 8 to about 58 in Firefox. It turns
off:

Since v0.55.8 ([#174](https://github.com/AngeloSha/uchiyomi/issues/174)), client-side links switch pages
synchronously in this mode; the outgoing page cannot leave the main body hidden while the next route is already open.

- the animated background, the film grain and the vignette;
- every backdrop blur, with the glass panels turning solid;
- smooth (Lenis) scrolling, leaving your browser's own scrolling;
- the cover blur-in and the loading shimmer;
- card tilt;
- the page and settings-panel transitions;
- the slide of messages as they appear, and the line along their bottom edge that drains as their time runs out;
- the glow and the tail on progress rings, which also stop turning and show a still dashed circle instead;
- the accent rim on cards (each keeps its plain border).
- the Library covers' hover while the page is scrolling, so a cover sliding under a still pointer no longer lifts and
  glows as it passes (since [#464](https://github.com/AngeloSha/uchiyomi/issues/464); in Firefox and Zen that alone was
  costing about a third of the frames). The hover comes back as soon as scrolling stops or you move the mouse.

It applies the moment you flip it, is saved to your **account** (`reduceEffects` in your settings, like the
accent colour), so it follows you to another device, and a copy is kept on the device for an offline launch —
cleared when you sign out, or when the server ends your session, alongside the offline library that copy
exists to serve, so the next person on a shared tablet gets their own setting. Signing in again brings it
back from your account. Your system's
*reduce motion* setting is separate: it keeps doing what it always did and does not turn this on. Since v0.49.0
it also stills the progress rings and messages the same way — no turning, no slide, no draining line — and a
message can then only be dismissed with ✕, not swiped.

**Behind a reverse proxy, login/cookies don't stick.** Set `PUBLIC_ORIGIN` to the exact public URL you use (e.g.
`https://manga.example.com`) so cookies and CORS match, and serve it over HTTPS.

**"Install app" / Add to Home Screen isn't offered.** PWAs need a secure context: serve Uchiyomi over HTTPS (or
`http://localhost`). On iOS, use Safari → Share → Add to Home Screen.

**Offline doesn't work over `http://192.168.…`.** Same cause, and worth stating on its own because it is the
one that surprises people: the service worker is what serves the app with no connection, and browsers only
register a service worker in a secure context. Over plain HTTP on a LAN address there is no worker, so
opening the app with no network shows the browser's error page rather than your downloads — even though the
chapters are on the device. Reading over HTTP while connected works fine. If you want offline, put it behind
HTTPS. The same holds for the desktop app connected to a server over `http://`.

**I lost my 2FA device.** Enter one of the recovery codes (shown when you enabled 2FA) on the login screen instead
of the 6-digit code — that is the intended way back in, so keep them somewhere that is not the phone.

If the recovery codes are gone too, the account cannot be recovered from the UI: turning 2FA off is
self-service (**Profile → Account → Two-factor authentication**) and needs the account's own password, and there is deliberately no admin
override. Someone with server access can clear it directly:

```bash
docker compose exec uchiyomi-db psql -U yomi -d yomi \
  -c "UPDATE users SET totp_enabled = false, totp_secret = NULL, recovery_codes = '{}' WHERE username = 'them';"
```

(The database user and database are both `yomi` in the shipped compose files, even on the install path.)

---

## 14. Uchiyomi Desktop

**Uchiyomi Desktop (beta)** is Uchiyomi as a program for Windows or a Mac. Since v0.45.0 it has two ways to
work, chosen on first launch: **On this computer** (the whole app on the PC, the library in a folder there, no
Docker and no account) or **Connect to my server** (a window onto the Uchiyomi server you already run).

Everything about it has moved to **[the desktop guide](DESKTOP.md)**, written for people who have never run a
server:

- [which file to download](DESKTOP.md#1-download-the-right-file), and the permanent download links;
- [the first launch on Windows and macOS](DESKTOP.md#2-install-it-and-open-it-the-first-time), step by step;
- [on this computer](DESKTOP.md#3-on-this-computer): the library folder, adding your first sources and the
  extension engine, the tray, how it differs from a server;
- [connecting to your own server](DESKTOP.md#4-connect-to-your-own-server): the address, sign-in portals,
  self-signed certificates, switching and forgetting a server;
- [updates](DESKTOP.md#5-updates), [backups](DESKTOP.md#6-backups-and-restoring-them),
  [where files live](DESKTOP.md#7-where-your-files-live), [uninstalling](DESKTOP.md#8-uninstalling),
  [troubleshooting](DESKTOP.md#9-if-something-goes-wrong) and
  [what it leaves out, and why](DESKTOP.md#10-what-the-desktop-app-leaves-out-and-why).

---

Questions or issues? Open an issue on the repo.

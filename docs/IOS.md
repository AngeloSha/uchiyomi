# Uchiyomi for iPhone and iPad

This experimental source beta integrates the SwiftUI/WKWebView client from [PR #390](https://github.com/AngeloSha/uchiyomi/pull/390) with UchiYomi v0.107's private libraries and account isolation. The native app prepares a verified copy of its server's web reader for offline launch. The IPA contains no server frontend, library, Apple credentials or personal signing profile.

**Current acceptance:** on November 10, 2026, the owner reported successful installation and basic operation on an iPhone and approved publishing the source. Protocol-2 integration, unsigned Linux packaging and server/browser tests do not establish every device behavior. The extended device checklist below, including offline reboot, account switching and in-place updates, remains pending. Earlier contributor builds do not verify this beta. GitHub Actions can build candidates; public IPA releases and AltStore source publishing remain disabled until maintainers explicitly enable them after release acceptance.

## Compatible server

Requires iOS/iPadOS 17+, a trusted HTTPS origin, a server with hosted password sign-in (including TOTP), and matching web and server builds. External/SSO-only sign-in, URL subpaths, client certificates, native push and App Store distribution are outside this candidate.

When the app asks you to sign in, check the server address below the Uchiyomi logo. Tap the address to choose another server, or tap **Sign in** to continue. iOS opens the selected HTTPS site in a system sign-in sheet, where Passwords can suggest credentials saved for the site. Complete any two-factor prompt, check the account shown under **Continue as**, and tap to return to the reader. An existing browser session can take you directly to the account confirmation. Cancelling returns you to the app's sign-in screen.

The iOS app requires hosted sign-in to start a new session. If the server needs an update, tap **Try again** after updating it, or tap the server address to choose another server. An existing session can still open the reader, and downloaded chapters remain available during an offline session.

`npm --prefix web run build` generates public `/mobile-assets.json` with native protocol **2**, offline database schema **2**, the web version, static files, byte sizes, hashes and deterministic build identity. A missing manifest returns JSON 404, never the HTML fallback. Both the BFF and split nginx static server support this route.

Protocol 2 requires v0.107's owner fencing and private-response contract. A protocol-1 frontend or older saved generation is refused, including during recovery; UI rollback never downgrades the offline database or the privacy contract. Frontend/backend versions must stay matched.

Custom static-file overrides (for example a mounted login background) must be copied into the private export before regenerating its manifest. A runtime file whose bytes differ from the generated inventory is correctly rejected during native preparation. Keep personal artwork outside tracked source and preserve its mounts when deploying.

## Unsigned build on Linux or Windows/WSL

Use pinned **xtool 1.24.0**, the matching official Linux Swift toolchain, and an iOS SDK from Apple's Xcode archive. Windows builds use WSL. Download the Xcode `.xip` through Apple's authenticated browser flow and leave the archive intact; SDK extraction runs on Linux. Apple sign-in, two-factor prompts and agreement acceptance belong to the owner. No Apple credentials are needed by the build-only command.

The installed server toolchain and SDK should live on the data disk. Its activation script must set `PATH`, temporary directories and Swift/XDG caches there. No SDK or generated build belongs in Git. Then run:

```sh
# Activate your local Swift/xtool installation first.
native_build="$(python3 ios/scripts/build-number.py)"
UCHI_IOS_BUILD="$native_build" bash ios/scripts/build-linux.sh "/absolute/data/path/ios-candidate-$native_build"
```

The script stages copies of the app and widget as separate targets in one Swift package, resolves Xcode plist variables, copies the brand image and icon, and runs `xtool dev build -c release --ipa`. The Xcode project stays unchanged. Signing and publication are separate steps. `prepare-xtool.py` refuses to replace an unowned output directory. Use a new build number and output path for each device candidate.

Outputs include the private IPA, `native-source.json` and `candidate.json`. The inspector checks ZIP paths, arm64 iOS Mach-O target, actual iOS SDK (27.1 or newer), application identity, networking policy and absence of personal provisioning/test bundles/bundled frontend. Its metadata deliberately leaves signature and physical-device verification false. Compilation/packaging success is not proof of correct iPhone runtime behavior.

For a local Xcode build, set the development team in the ignored `ios/Local.xcconfig`. The widget uses the app’s bundle identifier with `.DownloadWidget` appended. Set `UCHI_BUNDLE_IDENTIFIER` when running `ios/scripts/package.sh` to override the prefix for both targets. Keep signing keys and profiles out of Git.

## GitHub Actions candidates and optional releases

The **iOS beta** workflow (`.github/workflows/ios-release.yml`) runs for pull requests touching the native client, web frontend or workflow, for `ios-v*` tags, and through **Actions → iOS beta → Run workflow**. Manual runs take a numeric native version such as `0.1.0` and never publish. Ordinary pushes to `main` and server release tags (`v*`) do not trigger it.

It uses the GitHub-hosted `xcode-27` runner with Xcode 27.2, runs the existing distribution, manifest, native core/transport and real WebKit/lifecycle checks, and archives an arm64 device app. No Apple account, certificate, provisioning profile or signing secret is required. The package receives a local **ad-hoc signature with empty entitlements**; AltStore replaces that signature using the installing user's Apple account. It is not an App Store or directly installable developer-signed package.

Successful runs retain two artifacts for 14 days:

- `ios-altstore-candidate`: the IPA, `release.json` and `SHA256SUMS`. Metadata records the source revision/fingerprint, protocol/schema, SDK, version, build and checksum. Device acceptance flags remain false.
- `ios-source-preview`: a generated `altstore.json`, icon and landing page. Its download links are placeholders until the corresponding release exists; it is not a published source.

The bundle identifier remains `com.uchiyomi.reader` and the native version remains `0.1.0`. Linux and hosted builds share `ios/scripts/build-number.py`: automatic numbers are `2026111104` plus whole UTC seconds since November 11, 2026, exceeding the private builds already installed on devices. Hosted runs use the API's immutable run-creation time, so reruns retain their build identity; Linux uses current UTC unless an explicit `UCHI_IOS_BUILD` is supplied. A pre-epoch or invalid timestamp fails closed. Allocate once and record the chosen build for reproducible commands. An explicit old number remains available to reproduce a historical artifact, but cannot promote a new regressive release. Forks with existing installations must preserve their own app identity and coordinate their build sequence.

WebKit tests select the exact Xcode 27.2 simulator build `24B91016s` with iPhone Duo support; another 27.2 runtime is insufficient. Explicit simulator IDs receive the same validation. Process-heavy update, unavailable-server, profile-isolation and authentication fixtures each run in a fresh test host; every assertion and result bundle is retained. Incompatible protocol/schema tests refuse the cached reader until a compatible manifest returns, then verify saved chapters and queued progress are unchanged.

### Maintainer setup

Building candidates needs only GitHub Actions enabled and permission to use the hosted runner. To authorize **public beta releases** after completing the device checklist:

1. Under **Settings → Environments**, create `ios-release`. Configure required reviewers and allowed `ios-v*` tags if your release policy requires them.
2. Under **Settings → Secrets and variables → Actions → Variables**, add the repository variable `IOS_RELEASE_PUBLISH` with the exact value `true`.
3. Tag the intended commit with a new native release tag, for example `ios-v0.1.0-beta.1`, and push that tag. Native versions are independent of server versions. The accepted format is `ios-vMAJOR.MINOR.PATCH`, optionally followed by `-beta.N`; all releases from this workflow are marked prereleases and never replace the repository's latest stable release.

Only a successful tag build can enter the release job. It uses the built-in `GITHUB_TOKEN` with `contents: write` in that job only; build jobs have read-only contents/actions access, including fork pull requests. It verifies the tag/source revision and IPA, checks the complete published build/version ledger, uploads to a draft, downloads and checks every asset, then checks the ledger again before promotion. A new release must advance beyond installed/private and published build numbers without lowering the native version. Existing assets are immutable: rerun failed jobs to resume an interrupted upload; a full rebuild or simultaneous allocation that produces conflicting bytes cannot overwrite a published identity. An identical already-published release may be retried even after newer releases exist. Use a new tag and build number for a replacement build.

To also publish an **AltStore source on GitHub Pages**:

1. Confirm the repository's Pages site will be dedicated to this source. The source job deploys the entire site; see the existing-site note below.
2. Set **Settings → Pages → Build and deployment → Source** to **GitHub Actions**.
3. Allow `ios-v*` tags in the `github-pages` environment's deployment rules.
4. Set the repository variable `IOS_ALTSTORE_PUBLISH` to `true`, in addition to `IOS_RELEASE_PUBLISH`.

After a release succeeds, the source job downloads and verifies every advertised public iOS release, preserves version history, and publishes the feed using the configured Pages URL (including a custom domain, if configured). Add `<Pages URL>/altstore.json` in AltStore Classic. A failed fetch or verification leaves the deployed site unchanged. To disable future publication, remove the relevant variables; this does not remove existing releases or the live source.

**Existing Pages sites:** leave `IOS_ALTSTORE_PUBLISH` unset when another workflow publishes documentation or a website. Pages deployments replace the whole site, so two independent publishers cannot safely share it. Integrate `fetch-releases.py` and `altstore-source.py` into that site's build, generating into a new subdirectory such as `site/ios` with `--base-url "${PAGES_URL}/ios"`, then upload/deploy one combined artifact. The scripts work without enabling the dedicated source job. The project's separate `uchiyomi.com` homepage is not changed by this workflow.

## Install and use

Import your locally built or Actions-generated IPA into AltStore Classic with AltServer running on macOS or Windows, letting AltStore sign it with your own Apple account. If maintainers have enabled a public source, add its published source URL in AltStore instead. Keep that account and the effective installed app identity stable for subsequent in-place updates. Follow [AltStore's installation and refresh guidance](https://faq.altstore.io/altstore-classic/your-altstore).

1. Enter the compatible server's HTTPS origin and choose **Connect to server**.
2. Sign in to UchiYomi. The wrapper does not store your password; each server has an isolated Keychain cookie jar and persistent WebKit data store.
3. Tap **Offline** on a series to save all chapters, or use **More → Choose chapters to save offline**. Wait for the chapters to queue before locking the screen.
4. Reopen **Offline** to finish saving transferred files and start reading. Reading progress syncs with the same account when you reconnect.

Safari/PWA downloads live in separate storage. An expired offline identity or sign-out requires online sign-in again. Removing the app or its website data can remove local downloads; the server remains the durable library copy.

## Server profiles, updates and recovery

**Profile → This device → Manage servers** selects, adds or removes server profiles. **Reload interface** checks for an updated interface. Before sign-in, tap the server address below the Uchiyomi logo to open the server list. Older installed wrappers keep their existing menu until updated. A new wrapper opening an older saved protocol-2 frontend provides a small Servers fallback over the page until that frontend acknowledges its own Profile/login controls. The same fallback remains available when offline restrictions make Profile unreachable, even after dismissing the outage notice.

Every profile has its own stable local origin, UI cache, cookie jar and WebKit store. Switching cancels old requests and stops the previous web view. Removing a profile requires confirmation and removes only its local credentials/downloads/unsynced progress; reconnect first to sync progress you need to keep.

On the Duo (iOS 27.1+), the system side rail takes priority, including when folded. If there is no rail, a closed hinge, compact height and landscape orientation together select the top toolbar. In compact height, iOS can move individual destinations into its overflow menu. Other layouts keep web navigation, including regular iPhones.

The web app supplies its SVG glyphs as bounded 72-pixel PNG templates, translated labels, theme colours, selected destination, download badges and permissions. The full rail uses the web sidebar’s 22-point icons, 48-point rounded tiles and accent selection. **More** opens secondary destinations. Reading hides navigation and open web dialogs disable its actions.

The platform-independent `NavigationTransport` keeps routing and account checks in the web app. The iOS adapter observes the wrapper's layout and a new revision for each native placement. A fast fold can return to the same placement before WebKit sees the intermediate layout. The revision starts a fresh session in that case. Older wrappers can still offer a side rail without a revision.

The navigation capability stays at version 2. The host checks the origin, main frame, document and session identities, revisions, action IDs and image dimensions before acknowledging a presentation. Web controls remain available until that acknowledgement and return on disconnect or reset. Browser and PWA navigation are unchanged. Physical Duo acceptance includes folding, rotation and safe-area checks.

On a full launch or server selection, the app checks the manifest. Changed assets are staged separately, hash-checked, and activated atomically only after the complete inventory is verified again. Foreground resume does not replace the interface mid-chapter. A compatible previous generation remains available if downloading fails or the new interface cannot acknowledge startup. A reachable server declaring an incompatible protocol/schema cannot be used through a saved older frontend. That refusal is stored across cache instances and app restarts, blocks manual Restore too, and clears only after a validated compatible server manifest. Normal offline fallback remains available when no incompatibility has been recorded. Offline launch revalidates the saved inventory and hashes too.

## Lock Screen download progress

Use **Offline** on a series to save all available chapters, or **More → Choose chapters to save offline** for a selection. Keep the app open while it queues the chapters. You can then lock the screen or switch apps. [Force-quitting the app](https://developer.apple.com/documentation/foundation/urlsessionconfiguration/background%28withidentifier%3A%29) cancels unfinished transfers.

- **Transferred** on the Lock Screen counts files received by iOS. Several can arrive at once, so bytes can increase before the first chapter finishes. Only counts and sizes appear there.
- **Saved** on **Offline** counts chapters you can read. Reopen Uchiyomi to finish saving transferred files, even without a connection. Use **Pause**, **Resume** or **Cancel download** here. **Retry remaining** reuses complete files where possible.

On iOS 26 and later, **Tracking downloads** uses [continued processing](https://developer.apple.com/documentation/backgroundtasks/performing-long-running-tasks-on-ios-and-ipados) to sample the actual transfer counters about every five seconds while the app is in the background. iOS controls when the display updates. For CBZ and ZIP chapters the server provides exact sizes. With a mix of known and unknown sizes, each chapter gets equal weight and unknown sizes count on completion.

On older versions, or if the scheduler declines, **Uchiyomi downloads** updates when iOS reports progress. After 90 seconds without a new reading, the activity shows the time of the last update. Dismissing tracking or disabling Live Activities leaves transfers running. Keep **DownloadWidget** when installing through AltStore to see the activity.

### How the reader receives chapters

Both the wrapper and the server need background download support. The wrapper advertises `uchiyomiNative.offlineTransfers` version 1 at the profile's local origin. Browsers and wrappers without this capability keep their foreground queue. If the server lacks the transfer endpoint, the queue can switch to foreground downloads before the first handoff. Automatic favorites sync also stays in the foreground.

Each selected chapter has its own [server grant](api.md#offline-downloads) and a transfer ID scoped to the server and reader account. With `batchStatus` enabled, the reader checks up to 128 IDs at once. It can check accepted transfers individually when a batch check fails. iOS holds a temporary file until the reader commits the pages to its existing offline library. Removing a server cancels its transfers and clears its temporary files.

For device testing, add `UCHI_TRACKING_DIAGNOSTICS` to the app's Swift compilation conditions to save the latest tracking event in `Library/Caches/download-tracking.json`. The file contains timing, app state and aggregate transfer counts. An `expired` event means iOS ended tracking or the user dismissed it. Check the failed chapter count separately. This diagnostic is off by default.

## Native privacy and uploads

The upstream URLSession cache is disabled. The gateway sends `Cache-Control: no-store` by default and preserves the server's `Vary: *`, `Cache-Control: private, no-store` and `X-Uchiyomi-Private` headers. Native mode avoids service-worker registration/cache barriers/background-sync hints, while retaining foreground owner-scoped progress and v0.107's account-transition document replacement. Normal browser/PWA behavior remains unchanged.

WebKit can reuse standard 400px series thumbnails at their existing URLs when the server gives them a private cache lifetime. Covers marked `X-Uchiyomi-Private`, `no-store` or `Vary: *` keep their cache restrictions. The gateway leaves chapter pages and full-size posters uncached. WebKit manages storage and eviction independently of downloaded chapters.

Accounts on the same server profile share this thumbnail cache. A fresh cache hit can display an earlier cover without asking the server again, including after an account or permission change. Each server profile has its own WebKit store.

The loopback gateway accepts only the profile's host/origin and an HttpOnly capability cookie. Redirects are refused; gateway cookies and forwarded headers never reach another server. Request framing is parsed incrementally. Password/TOTP and other bounded JSON bodies stay in memory and are never spooled. Only library-upload fixed-length or chunked bodies use mode-0600 files inside an owned private upload directory and a file stream, instead of whole-upload RAM buffering. Failed/cancelled/expired connections remove their spool. Startup reaps marked, unlocked upload sessions left by a terminated app; file locks preserve uploads belonging to another active profile/process. A free-space reserve protects the device's database. Uploads allow up to 16 GiB plus multipart framing; ordinary request bodies allow 32 MiB. The upstream server still enforces its own smaller configured limits, content validation and account/library scope.

## Automated checks

```sh
node --test ios/scripts/manifest.test.mjs
PYTHONDONTWRITEBYTECODE=1 python3 -m unittest discover -s ios/Tests/Distribution
bash ios/scripts/test-transport.sh
```

The portable transport test compiles the **production HTTP framing/response file** and exercises uploads above the former eight-MiB limit, byte-fragmented chunk boundaries, malformed/ambiguous framing, authorization before spooling, size limits, cancelled-file cleanup, no plaintext credential files, crash-orphan cleanup that preserves active uploads, and private-response header encoding. It supplies only a small error-type shim; it does not emulate Apple networking, WebKit or cryptography.

Run the existing web authentication/native/offline regression tests and BFF static-root tests too. `swiftc -frontend -parse` and `swift package dump-package` are useful syntax/package checks, not iOS compilation or device execution. On macOS, the retained core/auth/WebKit suites provide additional real-platform coverage; Linux has no iOS Simulator execution.

## Required checks on this exact IPA

Record the IPA checksum, build number and effective signing identity with these results:

- Sign in with password; use a fixture account with TOTP too. Download two chapters, including one never opened before downloading.
- Disable connectivity, force-quit and cold-launch. Read both chapters, change position, restart the app and reboot the phone; verify pages and position remain.
- Reconnect and verify progress reaches the same server account. Interrupt/retry a download and image-chapter upload; completed data must remain intact.
- Switch between two accounts on one server, including private content and age restrictions. Delayed old-account requests must not display or modify the replacement account. Repeat with two servers whose chapter IDs overlap.
- Queue several chapters, lock the phone, and return to **Offline**. Verify that the saved count catches up and each page opens in Airplane Mode. Repeat with Live Activities turned off, then test pause, resume, cancellation and retry.
- Test rotation, background/foreground, external links and public share URLs.
- Install a higher-numbered candidate **in place**, without uninstalling. Keep downloaded pages, server profiles, session and a distinct unsynced offline position.
- Exercise a frontend update, failed/interrupted preparation and recovery; downloaded chapters and owner-scoped outbox remain. An older protocol-1 UI must never become the fallback.

The source beta is approved for publication. Complete these extended checks and obtain release approval before preparing a public IPA release or AltStore source feed. Historical contributor evidence remains in `ios/PROTOTYPE.md` and the upstream PR for provenance; none of it sets this beta's verification flags.

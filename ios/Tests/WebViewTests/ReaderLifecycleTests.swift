import XCTest
import WebKit
@testable import Uchiyomi

@MainActor
final class ReaderLifecycleTests: XCTestCase {
    func testOlderSavedFrontendKeepsNonReservingServerAccessUntilCurrentControlsAcknowledge() async throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        let store = ProfileStore(root: root)
        let profile = try store.profile(for: URL(string: "https://127.0.0.1:9")!, in: .init())
        try store.save(.init(profiles: [profile], selectedID: profile.id))
        let cache = AssetCache(root: store.directory(for: profile).appendingPathComponent("ui"))
        let ui = try await cache.prepare(client: ReaderFixture()) { _, _ in }
        try await cache.confirm(ui)
        let model = ReaderModel(root: root, assetClient: { _ in UnavailableReaderFixture() })
        func waitForFallback(_ expected: Bool) async throws {
            for _ in 0..<200 {
                if model.showServerFallback == expected { return }
                try await Task.sleep(nanoseconds: 20_000_000)
            }
            XCTFail("Legacy server fallback did not become \(expected)")
        }
        do {
            await model.restore()
            try await waitForPath(model, "/")
            try await waitForFallback(true)
            // Let the model release its view before deleting the persistent store.
            // An async test's strong local can otherwise outlive this lexical scope.
            weak var web: WKWebView? = try XCTUnwrap(model.webView)
            _ = try await web?.evaluateJavaScript("uchiyomiNative.appActions.request('servers'); true")
            for _ in 0..<100 {
                if model.showingServers { break }
                try await Task.sleep(nanoseconds: 20_000_000)
            }
            XCTAssertTrue(model.showingServers, "An old offline frontend must retain a usable server picker")
            model.showingServers = false
            let retired = try await web?.evaluateJavaScript("({version:1,documentID:uchiyomiNative.appActions.documentID,action:'controls-ready'})")
            _ = try await web?.evaluateJavaScript("uchiyomiNative.appActions.request('controls-ready'); true")
            try await waitForFallback(false)

            _ = try await web?.evaluateJavaScript("uchiyomiNative.appActions.request('controls-unavailable'); true")
            try await waitForFallback(true)
            model.dismissStatus()
            XCTAssertTrue(model.showServerFallback, "Dismissing the outage notice must not strand server selection while Profile is offline")
            _ = try await web?.evaluateJavaScript("uchiyomiNative.appActions.request('controls-ready'); true")
            try await waitForFallback(false)

            model.readerDocumentStarted(try XCTUnwrap(web))
            web?.reload()
            try await waitForPath(model, "/")
            try await waitForFallback(true)
            _ = try await web?.callAsyncJavaScript("window.webkit.messageHandlers.appActions.postMessage(retired); return true", arguments: ["retired": retired!], in: nil, contentWorld: .page)
            try await Task.sleep(nanoseconds: 100_000_000)
            XCTAssertTrue(model.showServerFallback, "A retired document must not hide the new document's recovery control")
            _ = try await web?.evaluateJavaScript("uchiyomiNative.appActions.request('controls-ready'); true")
            try await waitForFallback(false)
            await model.addServer()
            XCTAssertNil(web, "The old reader must close before its persistent store is removed")
        } catch {
            await model.addServer()
            throw error
        }
        try KeychainCookieVault(profileID: profile.id).remove()
        try await removeFixtureStore(profile.id)
        try FileManager.default.removeItem(at: root)
    }

    private func readerWindow() throws -> UIWindow {
        let scene = try XCTUnwrap(UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first)
        let window = UIWindow(windowScene: scene)
        window.frame = scene.coordinateSpace.bounds
        window.rootViewController = UIViewController()
        window.makeKeyAndVisible()
        return window
    }

    private func mountReader(_ model: ReaderModel, in window: UIWindow) throws {
        let host = try XCTUnwrap(window.rootViewController?.view)
        let web = try XCTUnwrap(model.webView)
        web.frame = host.bounds
        host.addSubview(web)
    }

    private func waitForPath(_ model: ReaderModel, _ path: String, line: UInt = #line) async throws {
        let view = try XCTUnwrap(model.webView)
        let deadline = ContinuousClock.now + .seconds(30)
        var lastDocumentState = "No local document committed"
        while ContinuousClock.now < deadline {
            if !view.isLoading, let url = view.url, model.isLocal(url) {
                do {
                    lastDocumentState = try await view.evaluateJavaScript("document.readyState + ' ' + location.pathname") as? String ?? "Unknown document state"
                    if lastDocumentState == "complete " + path { return }
                } catch { lastDocumentState = error.localizedDescription }
            }
            try await Task.sleep(nanoseconds: 100_000_000)
        }
        throw ClientError.invalid("Expected \(path) at line \(line). URL: \(view.url?.absoluteString ?? "nil"). Loading: \(view.isLoading). Document: \(lastDocumentState).")
    }

    private func cleanUpAfterTest(_ profileIDs: [UUID], root: URL) {
        // WebKit can keep its network process alive while a test's async frame still owns a view.
        addTeardownBlock { @MainActor in
            for id in profileIDs {
                try KeychainCookieVault(profileID: id).remove()
                try await self.removeFixtureStore(id)
            }
            try FileManager.default.removeItem(at: root)
        }
    }

    func testColdLaunchStartsAtHomeWhileResumeKeepsCurrentPage() async throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        let store = ProfileStore(root: root)
        let profile = try store.profile(for: URL(string: "https://127.0.0.1:9")!, in: .init())
        try store.save(.init(profiles: [profile], selectedID: profile.id))
        let cache = AssetCache(root: store.directory(for: profile).appendingPathComponent("ui"))
        let ui = try await cache.prepare(client: ReaderFixture()) { _, _ in }
        try await cache.confirm(ui)
        cleanUpAfterTest([profile.id], root: root)
        let window = try readerWindow()
        defer { window.isHidden = true; window.rootViewController = nil }
        var model = ReaderModel(root: root, assetClient: { _ in UnavailableReaderFixture() })
        do {
            await model.restore()
            try mountReader(model, in: window)
            XCTAssertNil(model.error)
            XCTAssertEqual(model.status, "Server unavailable. You’re using the saved offline reader.")
            XCTAssertEqual(model.serverStatuses[profile.id], .unavailable)
            try await waitForPath(model, "/")
            model.webView?.load(URLRequest(url: URL(string: "/reader/?book=fixture-1", relativeTo: profile.localOrigin)!.absoluteURL))
            try await waitForPath(model, "/reader/")
            await model.resume()
            try await waitForPath(model, "/reader/")

            // Release the view/listener and create a new model from persisted state,
            // as a process restart does. A previous reader URL must not be restored.
            model.webView?.removeFromSuperview()
            await model.addServer()
            model = ReaderModel(root: root, assetClient: { _ in UnavailableReaderFixture() })
            await model.restore()
            try mountReader(model, in: window)
            try await waitForPath(model, "/")
            XCTAssertEqual(model.selectedID, profile.id)
            let query = try await model.webView?.evaluateJavaScript("location.search") as? String
            XCTAssertEqual(query, "")
        } catch {
            model.webView?.removeFromSuperview()
            await model.addServer()
            throw error
        }
        model.webView?.removeFromSuperview()
        await model.addServer()
    }

    private func withPreparedReader(
        localProbe: @escaping @MainActor (Gateway) async -> Bool = { await $0.isReachable() },
        _ check: (ReaderModel, WKWebView) async throws -> Void
    ) async throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        let store = ProfileStore(root: root)
        let profile = try store.profile(for: URL(string: "https://127.0.0.1:9")!, in: .init())
        try store.save(.init(profiles: [profile], selectedID: profile.id))
        let cache = AssetCache(root: store.directory(for: profile).appendingPathComponent("ui"))
        let ui = try await cache.prepare(client: ReaderFixture(revision: "recovery")) { _, _ in }
        try await cache.confirm(ui)
        cleanUpAfterTest([profile.id], root: root)
        let window = try readerWindow()
        defer { window.isHidden = true; window.rootViewController = nil }
        let model = ReaderModel(root: root, assetClient: { _ in UnavailableReaderFixture() }, localProbe: localProbe)
        do {
            await model.restore()
            try mountReader(model, in: window)
            try await waitForPath(model, "/")
            try await check(model, XCTUnwrap(model.webView))
            XCTAssertNil(model.error)
            if !model.addingServer {
                let cookies = await model.webView?.configuration.websiteDataStore.httpCookieStore.allCookies()
                XCTAssertTrue(cookies?.first { $0.name == "uchiyomi_gateway" }?.isHTTPOnly == true)
                let visible = try await model.webView?.evaluateJavaScript("document.cookie.includes('uchiyomi_gateway=')") as? Bool
                XCTAssertEqual(visible, false)
            }
        } catch {
            model.webView?.removeFromSuperview()
            await model.addServer()
            throw error
        }
        model.webView?.removeFromSuperview()
        await model.addServer()
    }

    private func loseGatewayCookie(_ view: WKWebView) async throws {
        let store = view.configuration.websiteDataStore.httpCookieStore
        let cookies = await store.allCookies()
        let cookie = try XCTUnwrap(cookies.first { $0.name == "uchiyomi_gateway" })
        await store.deleteCookie(cookie)
        let remaining = await store.allCookies()
        XCTAssertFalse(remaining.contains { $0.name == cookie.name })
    }

    func testOverlappingResumesRecoverLostListenerWithoutReloading() async throws {
        let disconnected = expectation(description: "Local listener stopped")
        let overlapping = expectation(description: "Second resume started")
        var probes = 0
        try await withPreparedReader(localProbe: { gateway in
            probes += 1
            guard probes == 1 else { return false }
            await gateway.stop()
            disconnected.fulfill()
            await self.fulfillment(of: [overlapping], timeout: 5)
            return false
        }) { model, view in
            _ = try await view.evaluateJavaScript("history.pushState(null, '', '/reader/?book=1'); window.currentPage = 12")
            model.suspend()
            let first = Task { await model.resume() }
            await fulfillment(of: [disconnected], timeout: 5)
            overlapping.fulfill()
            await model.resume()
            await first.value
            XCTAssertEqual(probes, 1)
            XCTAssertTrue(model.webView === view)
            let retained = try await view.evaluateJavaScript("location.pathname + location.search === '/reader/?book=1' && window.currentPage === 12") as? Bool
            XCTAssertEqual(retained, true)
            let status = try await view.callAsyncJavaScript("""
                return (await fetch('/downloads/', {cache: 'no-store'})).status
                """, arguments: [:], in: nil, contentWorld: .page) as? Int
            XCTAssertEqual(status, 200)
            await model.resume()
            XCTAssertEqual(probes, 1, "Already in the foreground")
        }
    }

    func testConnectionErrorDistinguishesLocalReaderFromRemoteServer() async throws {
        try await withPreparedReader { model, view in
            let local = try XCTUnwrap(view.url)
            let remote = try XCTUnwrap(URL(string: "https://example.org/"))
            func failure(_ url: URL) -> NSError {
                NSError(domain: NSURLErrorDomain, code: NSURLErrorCannotConnectToHost,
                        userInfo: [NSURLErrorFailingURLErrorKey: url])
            }
            model.navigationFailed(view, error: failure(local))
            XCTAssertTrue(model.error?.contains("reader on this device") == true)
            model.navigationFailed(view, error: failure(remote))
            XCTAssertEqual(model.error, failure(remote).localizedDescription)
            model.error = nil
        }
    }

    func testRetiringReaderDuringProbeCannotRestartItsListener() async throws {
        let probing = expectation(description: "Local probe pending")
        let retired = expectation(description: "Reader closed")
        var oldGateway: Gateway?
        try await withPreparedReader(localProbe: { gateway in
            oldGateway = gateway
            probing.fulfill()
            await self.fulfillment(of: [retired], timeout: 5)
            return false
        }) { model, _ in
            model.suspend()
            let resume = Task { await model.resume() }
            await fulfillment(of: [probing], timeout: 5)
            await model.addServer()
            retired.fulfill()
            await resume.value
            XCTAssertNil(model.webView)
            let gateway = try XCTUnwrap(oldGateway)
            let reachable = await gateway.isReachable()
            XCTAssertFalse(reachable, "A retired reader must not reclaim its port")
            await gateway.stop()
        }
    }

    func testResumeRestoresGatewayCookieWithoutReloading() async throws {
        try await withPreparedReader { model, view in
            _ = try await view.evaluateJavaScript("history.pushState(null, '', '/reader/?book=1'); window.currentPage = 12")
            model.suspend()
            try await loseGatewayCookie(view)
            let denial = try await view.callAsyncJavaScript("""
                const response = await fetch('/downloads/', {cache: 'no-store'});
                return response.status === 403 && (await response.json()).error === 'local_access_denied';
                """, arguments: [:], in: nil, contentWorld: .page) as? Bool
            XCTAssertEqual(denial, true, "A subresource request must not trigger document recovery")
            await model.resume()
            let status = try await view.callAsyncJavaScript("""
                return (await fetch('/downloads/', {cache: 'no-store'})).status
                """, arguments: [:], in: nil, contentWorld: .page) as? Int
            XCTAssertEqual(status, 200)
            XCTAssertTrue(model.webView === view)
            let retained = try await view.evaluateJavaScript("location.pathname + location.search === '/reader/?book=1' && window.currentPage === 12") as? Bool
            XCTAssertEqual(retained, true)
        }
    }

    func testNavigationRecoversLostGatewayCookie() async throws {
        try await withPreparedReader { model, view in
            _ = try await view.evaluateJavaScript("localStorage.setItem('readingPosition', '12'); true")
            try await loseGatewayCookie(view)
            let target = try XCTUnwrap(URL(string: "/reader/?book=fixture-2#page-12", relativeTo: view.url)?.absoluteURL)
            view.load(URLRequest(url: target))
            // Allow time for both the canceled load and the replacement document.
            try await waitForPath(model, "/reader/")
            // A JSON 403 also finishes loading at the requested URL.
            let title = try await view.evaluateJavaScript("document.title") as? String
            XCTAssertEqual(title, "Reader fixture recovery")
            XCTAssertEqual(view.url, target)
            let position = try await view.evaluateJavaScript("localStorage.getItem('readingPosition')") as? String
            XCTAssertEqual(position, "12")

            // A later, independent loss must also recover at the default launch URL.
            try await loseGatewayCookie(view)
            let root = try XCTUnwrap(URL(string: "/", relativeTo: target)?.absoluteURL)
            view.load(URLRequest(url: root))
            try await waitForPath(model, "/")
            let home = try await view.evaluateJavaScript("document.title") as? String
            XCTAssertEqual(home, "Reader fixture recovery")
        }
    }

    func testManualRecoveryCannotReopenKnownIncompatibleBackend() async throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        let store = ProfileStore(root: root)
        let profile = try store.profile(for: URL(string: "https://127.0.0.1:9")!, in: .init())
        try store.save(.init(profiles: [profile], selectedID: profile.id))
        let cache = AssetCache(root: store.directory(for: profile).appendingPathComponent("ui"))
        let first = try await cache.prepare(client: ReaderFixture(revision: "first")) { _, _ in }
        try await cache.confirm(first)
        let second = try await cache.prepare(client: ReaderFixture(revision: "second")) { _, _ in }
        try await cache.confirm(second)
        let remote = CompatibilityReaderFixture()
        var model = ReaderModel(root: root, assetClient: { _ in remote })
        do {
            await model.restore()
            XCTAssertNotNil(model.error)
            XCTAssertNil(model.webView)
            XCTAssertFalse(model.canRecover)
            // Invoke the real action even if a stale button/callback retained it.
            model.canRecover = true
            await model.recover()
            XCTAssertNil(model.webView, "Restore reopened a UI against an incompatible server")
            await model.addServer()
            // A process/model restart with a now-unavailable server must not discard the recorded refusal.
            remote.offline = true
            model = ReaderModel(root: root, assetClient: { _ in remote })
            await model.restore()
            XCTAssertNil(model.webView)
            XCTAssertNotNil(model.error)
            XCTAssertFalse(model.canRecover)
            // Only an accepted compatible manifest clears the refusal and restores the recovery action.
            remote.offline = false; remote.protocolVersion = 2
            await model.retry()
            XCTAssertNotNil(model.webView)
            XCTAssertNil(model.error)
            XCTAssertTrue(model.canRecover)
            await model.recover()
            XCTAssertNotNil(model.webView)
            XCTAssertNil(model.error)
        } catch {
            await model.addServer()
            try? await removeFixtureStore(profile.id)
            try? FileManager.default.removeItem(at: root)
            throw error
        }
        await model.addServer()
        try await removeFixtureStore(profile.id)
        try FileManager.default.removeItem(at: root)
    }

    func testServerAvailabilityChecksRefreshAndIgnoreCancelledOrRemovedProfiles() async throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        let store = ProfileStore(root: root)
        let first = try store.profile(for: URL(string: "https://available.example")!, in: .init())
        let second = try store.profile(for: URL(string: "https://unavailable.example")!, in: .init(profiles: [first]))
        try store.save(.init(profiles: [first, second], selectedID: nil))
        let probe = AvailabilityProbeFixture()
        let model = ReaderModel(root: root, serverProbe: { await probe.check($0) })
        await model.restore()
        func waitForProbes(_ count: Int = 2) async throws {
            for _ in 0..<100 {
                if await probe.count == count { return }
                try await Task.sleep(nanoseconds: 10_000_000)
            }
            XCTFail("Availability checks did not start")
        }
        let check = Task { await model.refreshServerStatuses() }
        try await waitForProbes()
        XCTAssertEqual(model.serverStatuses[first.id], .checking)
        XCTAssertEqual(model.serverStatuses[second.id], .checking)
        await probe.complete(first.origin, with: .available)
        await probe.complete(second.origin, with: .unavailable)
        await check.value
        XCTAssertEqual(model.serverStatuses[first.id], .available)
        XCTAssertEqual(model.serverStatuses[second.id], .unavailable)

        // A newer refresh must restore the last completed observation if cancelled,
        // even when it replaced a refresh that was already showing "Checking".
        let older = Task { await model.refreshServerStatuses() }
        try await waitForProbes()
        let newer = Task { await model.refreshServerStatuses() }
        try await waitForProbes(4)
        await probe.complete(first.origin, with: .unavailable)
        await probe.complete(second.origin, with: .available)
        await older.value
        XCTAssertEqual(model.serverStatuses[first.id], .checking)
        newer.cancel()
        await probe.complete(first.origin, with: .unavailable)
        await probe.complete(second.origin, with: .available)
        await newer.value
        XCTAssertEqual(model.serverStatuses[first.id], .available)
        XCTAssertEqual(model.serverStatuses[second.id], .unavailable)

        let cancelled = Task { await model.refreshServerStatuses() }
        try await waitForProbes()
        cancelled.cancel()
        await probe.complete(first.origin, with: .unavailable)
        await probe.complete(second.origin, with: .available)
        await cancelled.value
        XCTAssertEqual(model.serverStatuses[first.id], .available)
        XCTAssertEqual(model.serverStatuses[second.id], .unavailable)

        let removed = Task { await model.refreshServerStatuses() }
        try await waitForProbes()
        await model.forget(second)
        XCTAssertNil(model.error)
        await probe.complete(first.origin, with: .available)
        await probe.complete(second.origin, with: .available)
        await removed.value
        XCTAssertNil(model.serverStatuses[second.id])
        XCTAssertEqual(model.profiles, [first])
        try FileManager.default.removeItem(at: root)
    }

    func testRecoveredOutageClearsOnResumeAndWhileReadingWithoutReload() async throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        let store = ProfileStore(root: root)
        let profile = try store.profile(for: URL(string: "https://127.0.0.1:9")!, in: .init())
        try store.save(.init(profiles: [profile], selectedID: profile.id))
        let cache = AssetCache(root: store.directory(for: profile).appendingPathComponent("ui"))
        let ui = try await cache.prepare(client: ReaderFixture()) { _, _ in }
        try await cache.confirm(ui)
        let probe = RecoveryProbeFixture()
        let model = ReaderModel(root: root, assetClient: { _ in UnavailableReaderFixture() },
                                outageRetryInterval: 50_000_000, serverProbe: { _ in await probe.check() })
        func waitForRecovery() async throws {
            for _ in 0..<100 {
                if model.status == nil { return }
                try await Task.sleep(nanoseconds: 20_000_000)
            }
            XCTFail("Recovered server left its outage notice visible")
        }
        do {
            await model.restore()
            model.suspend()
            XCTAssertNotNil(model.status)
            model.webView?.load(URLRequest(url: URL(string: "/reader/?book=fixture-1", relativeTo: profile.localOrigin)!.absoluteURL))
            try await waitForPath(model, "/reader/")
            let identity = ObjectIdentifier(try XCTUnwrap(model.webView))
            _ = try await model.webView?.evaluateJavaScript("window.retainedPage = 42")
            await probe.recover()
            try await Task.sleep(nanoseconds: 150_000_000)
            XCTAssertNotNil(model.status, "Background app must not keep polling")
            await model.resume()
            try await waitForRecovery()
            XCTAssertEqual(model.serverStatuses[profile.id], .available)
            XCTAssertEqual(ObjectIdentifier(try XCTUnwrap(model.webView)), identity)
            try await waitForPath(model, "/reader/")
            let retained = try await model.webView?.evaluateJavaScript("window.retainedPage") as? Int
            XCTAssertEqual(retained, 42, "Recovery check must not reload the reader")

            // An outage that recovers while the reader stays open also clears itself.
            await model.choose(profile)
            XCTAssertNotNil(model.status)
            try await waitForRecovery()
            XCTAssertEqual(model.serverStatuses[profile.id], .available)
            // Availability must not erase unrelated update/storage feedback.
            model.status = "Not enough storage to save the update."
            await model.refreshServerStatuses()
            XCTAssertEqual(model.status, "Not enough storage to save the update.")

            await model.choose(profile)
            model.dismissStatus()
            let count = await probe.count
            try await Task.sleep(nanoseconds: 150_000_000)
            let afterDismissal = await probe.count
            XCTAssertEqual(afterDismissal, count, "Dismissed outage must stop retrying")
        } catch {
            await model.addServer()
            try? await removeFixtureStore(profile.id)
            try? FileManager.default.removeItem(at: root)
            throw error
        }
        await model.addServer()
        try await removeFixtureStore(profile.id)
        try FileManager.default.removeItem(at: root)
    }

    private func removeFixtureStore(_ id: UUID) async throws {
        // A fresh simulator can retain WebKit's network process after the view is gone.
        // The app exposes retry on removal failure; fixture teardown waits for that same
        // asynchronous shutdown without making lifecycle assertions depend on its timing.
        // Up to about 30 s: on GitHub's macOS runners the network process held the store
        // past the 2 s this waited before, twice in a row (11-13), while every assertion passed.
        for attempt in 0..<40 {
            do { try await NativeWebView.removeStore(for: id); return }
            catch {
                if attempt == 39 { throw error }
                try await Task.sleep(nanoseconds: 750_000_000)
            }
        }
    }
    func testRetiredReaderCannotAcknowledgeReopenedGeneration() async throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        let store = ProfileStore(root: root)
        let profile = try store.profile(for: URL(string: "https://127.0.0.1:9")!, in: .init())
        try store.save(.init(profiles: [profile], selectedID: profile.id))
        let cache = AssetCache(root: store.directory(for: profile).appendingPathComponent("ui"))
        _ = try await cache.prepare(client: ReaderFixture()) { _, _ in }
        let model = ReaderModel(root: root)
        await model.restore()
        var retired: WKWebView? = try XCTUnwrap(model.webView)
        for _ in 0..<100 {
            if (try? await retired?.evaluateJavaScript("document.readyState === 'complete' && !!window.uchiyomiNative")) as? Bool == true { break }
            try await Task.sleep(nanoseconds: 20_000_000)
        }
        // Reopening the same cache generation still creates a different reader instance.
        await model.choose(profile)
        XCTAssertNotNil(model.webView)
        XCTAssertFalse(model.webView === retired)
        XCTAssertTrue(model.awaitingConfirmation)
        model.error = "Current reader has not started"
        _ = try await retired?.evaluateJavaScript("window.uchiyomiNative.ready(); true")
        try await Task.sleep(nanoseconds: 100_000_000)
        XCTAssertTrue(model.awaitingConfirmation, "Retired web view acknowledged the new reader")
        XCTAssertEqual(model.error, "Current reader has not started")
        let pending = try await cache.needsConfirmation()
        XCTAssertTrue(pending, "Retired callback confirmed the cached generation")
        retired = nil
        for _ in 0..<100 {
            if (try? await model.webView?.evaluateJavaScript("document.readyState === 'complete' && !!window.uchiyomiNative")) as? Bool == true { break }
            try await Task.sleep(nanoseconds: 20_000_000)
        }
        _ = try await model.webView?.evaluateJavaScript("window.uchiyomiNative.ready(); true")
        for _ in 0..<100 {
            if !model.awaitingConfirmation { break }
            try await Task.sleep(nanoseconds: 20_000_000)
        }
        XCTAssertFalse(model.awaitingConfirmation)
        XCTAssertNil(model.error)
        let confirmed = try await cache.needsConfirmation()
        XCTAssertFalse(confirmed, "The current reader must still be able to acknowledge startup")
        await model.addServer()
        try KeychainCookieVault(profileID: profile.id).remove()
        try await removeFixtureStore(profile.id)
        try FileManager.default.removeItem(at: root)
    }

    func testAddingServerCannotOverlapProfileSelection() async throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        let store = ProfileStore(root: root)
        let first = try store.profile(for: URL(string: "https://127.0.0.1:9")!, in: .init())
        let second = try store.profile(for: URL(string: "https://127.0.0.1:10")!, in: .init(profiles: [first]))
        try store.save(.init(profiles: [first, second], selectedID: first.id))
        for profile in [first, second] {
            let cache = AssetCache(root: store.directory(for: profile).appendingPathComponent("ui"))
            let ui = try await cache.prepare(client: ReaderFixture()) { _, _ in }
            try await cache.confirm(ui)
        }
        cleanUpAfterTest([first.id, second.id], root: root)
        let window = try readerWindow()
        defer { window.isHidden = true; window.rootViewController = nil }
        let model = ReaderModel(root: root, assetClient: { _ in UnavailableReaderFixture() })
        await model.restore()
        XCTAssertNil(model.error)
        try mountReader(model, in: window)
        try await waitForPath(model, "/")
        // Keep the old view alive to reproduce SwiftUI retaining it across a transition.
        var retired: WKWebView? = try XCTUnwrap(model.webView)
        let adding = Task { await model.addServer() }
        for _ in 0..<100 {
            if model.webView == nil { break }
            try await Task.sleep(nanoseconds: 10_000_000)
        }
        XCTAssertNil(model.webView)
        XCTAssertTrue(model.busy, "Server teardown must exclude a second transition")
        await model.choose(second)
        XCTAssertEqual(model.selectedID, first.id, "Selection changed during teardown")
        XCTAssertNil(model.webView, "A second reader opened during teardown")
        retired?.removeFromSuperview()
        retired = nil
        await adding.value
        XCTAssertFalse(model.busy)
        XCTAssertTrue(model.addingServer)
        XCTAssertEqual(model.address, "")
        // Selecting a saved server works again once teardown completes.
        await model.choose(second)
        XCTAssertEqual(model.selectedID, second.id)
        try mountReader(model, in: window)
        try await waitForPath(model, "/")
        model.webView?.removeFromSuperview()
        await model.addServer()
    }
}

private actor AvailabilityProbeFixture {
    private var pending: [URL: [CheckedContinuation<ServerAvailability, Never>]] = [:]
    var count: Int { pending.values.reduce(0) { $0 + $1.count } }
    func check(_ origin: URL) async -> ServerAvailability {
        await withCheckedContinuation { pending[origin, default: []].append($0) }
    }
    func complete(_ origin: URL, with result: ServerAvailability) {
        guard pending[origin]?.isEmpty == false else { return }
        pending[origin]?.removeFirst().resume(returning: result)
    }
}

private actor RecoveryProbeFixture {
    private var available = false
    private(set) var count = 0
    func recover() { available = true }
    func check() -> ServerAvailability {
        count += 1
        return available ? .available : .unavailable
    }
}

private struct UnavailableReaderFixture: AssetFetching {
    func assetResponse(_ path: String, maxBytes: Int) async throws -> HTTPResponse {
        HTTPResponse(status: 502, headers: ["Content-Type": "text/html"], body: Data("This App is Down".utf8))
    }
}

private struct ReaderFixture: AssetFetching {
    private let paths = ["/index.html", "/downloads/index.html", "/reader/index.html", "/index.txt", "/downloads/index.txt", "/reader/index.txt", "/_next/static/reader.js"]
    let revision: String
    init(revision: String = "fixture") { self.revision = revision }
    private var bytes: Data { Data("<!doctype html><title>Reader fixture \(revision)</title>".utf8) }
    func assetResponse(_ path: String, maxBytes: Int) async throws -> HTTPResponse {
        if path == "/mobile-assets.json" {
            let manifest = AssetManifest(schemaVersion: 1, protocolVersion: 2, offlineSchemaVersion: 2,
                buildId: AssetManifest.digest(bytes), files: paths.map {
                    .init(path: $0, size: bytes.count, sha256: AssetManifest.digest(bytes), contentType: "text/html")
                })
            return HTTPResponse(status: 200, headers: ["Content-Type": "application/json"], body: try JSONEncoder().encode(manifest))
        }
        return HTTPResponse(status: 200, body: bytes)
    }
}

private final class CompatibilityReaderFixture: AssetFetching {
    var protocolVersion = 3
    var offline = false
    func assetResponse(_ path: String, maxBytes: Int) async throws -> HTTPResponse {
        if offline { throw URLError(.notConnectedToInternet) }
        var reply = try await ReaderFixture(revision: "second").assetResponse(path, maxBytes: maxBytes)
        if path == "/mobile-assets.json" {
            var object = try JSONSerialization.jsonObject(with: reply.body) as! [String: Any]
            object["protocolVersion"] = protocolVersion
            reply.body = try JSONSerialization.data(withJSONObject: object)
        }
        return reply
    }
}

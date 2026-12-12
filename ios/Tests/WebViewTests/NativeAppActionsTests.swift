import XCTest
import WebKit
@testable import Uchiyomi

@MainActor
final class NativeAppActionsTests: XCTestCase {
    private func waitFor(_ condition: () async throws -> Bool) async throws {
        for _ in 0..<200 {
            if try await condition() { return }
            try await Task.sleep(nanoseconds: 20_000_000)
        }
        throw ClientError.invalid("App controls fixture did not settle")
    }

    func testEarlyAcknowledgementWaitsForTheCurrentDocumentToFinish() async throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        let profile = ServerProfile(id: UUID(), origin: URL(string: "https://127.0.0.1:9")!, port: UInt16.random(in: 49152...60999))
        let cache = AssetCache(root: root)
        let ui = try await cache.prepare(client: AppControlsPage()) { _, _ in }
        let client = try RemoteClient(origin: profile.origin, vault: AppControlsEmptyVault())
        let gateway = Gateway(profile: profile, ui: ui, client: client)
        try await gateway.start()
        var actions: [NativeAppAction] = []
        var expectedAction: XCTestExpectation?
        let bridge = NativeAppActionsBridge(origin: profile.localOrigin) { action in
            actions.append(action)
            expectedAction?.fulfill()
        }
        let web = try await NativeWebView.make(profile: profile, policy: gateway.policy, appActions: bridge)
        defer { bridge.retire(); web.stopLoading(); client.cancel(); try? FileManager.default.removeItem(at: root) }
        bridge.setNavigationLayout(.side)
        for (index, mode) in ["current", "retired", "current"].enumerated() {
            let step = "navigation \(index + 1) (\(mode))"
            let before: [NativeAppAction] = index == 0 ? [] : [.controlsReady]
            let after = mode == "retired" ? before : before + [.controlsReady]
            expectedAction = mode == "retired" ? nil : XCTestExpectation(description: "current document acknowledged")
            bridge.reset()
            let gate = AppControlsLoadGate {
                XCTAssertEqual(actions, before, "\(step) acknowledged before didFinish")
                bridge.documentDidFinish()
            }
            web.navigationDelegate = gate
            web.configuration.userContentController.add(gate, name: "fixtureLoading")
            defer {
                gate.releaseFrame()
                web.navigationDelegate = nil
                web.configuration.userContentController.removeScriptMessageHandler(forName: "fixtureLoading")
            }
            func observed(_ events: [XCTestExpectation]) async -> Bool {
                let result = await XCTWaiter.fulfillment(of: events, timeout: 20)
                guard result == .completed else {
                    XCTFail("\(step): \(result) waiting for \(events.map(\.expectationDescription)); " +
                            "isLoading=\(web.isLoading), events=\(gate.events), actions=\(actions)")
                    return false
                }
                return true
            }
            let url = URL(string: "/?ack=\(mode)", relativeTo: profile.localOrigin)!.absoluteURL
            gate.navigation = web.load(URLRequest(url: url))
            guard await observed([gate.frameRequested, gate.earlyMessage]) else { break }
            XCTAssertTrue(web.isLoading, "\(step) must still be loading when native receives the envelope")
            XCTAssertEqual(actions, before, "A loading document must not open app controls")
            gate.releaseFrame()
            // didFinish publishes the layout only after checking this document's identity in WebKit.
            // Wait for that round trip even for the stale envelope, which must produce no action.
            guard await observed([gate.finished, gate.layoutApplied] + [expectedAction].compactMap { $0 }) else { break }
            XCTAssertEqual(actions, after, "Only the current document can acknowledge app controls")
        }
        await gateway.stop()
    }

    func testOnlyCurrentLocalMainDocumentCanOpenAppControls() async throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        let profile = ServerProfile(id: UUID(), origin: URL(string: "https://127.0.0.1:9")!, port: UInt16.random(in: 49152...60999))
        let cache = AssetCache(root: root)
        let ui = try await cache.prepare(client: AppControlsPage()) { _, _ in }
        let client = try RemoteClient(origin: profile.origin, vault: AppControlsEmptyVault())
        let gateway = Gateway(profile: profile, ui: ui, client: client)
        try await gateway.start()
        var actions: [NativeAppAction] = []
        var ready = false
        let bridge = NativeAppActionsBridge(origin: profile.localOrigin) { actions.append($0) }
        let web = try await NativeWebView.make(profile: profile, policy: gateway.policy, appActions: bridge) { ready = true }
        defer { bridge.retire(); web.stopLoading(); client.cancel(); try? FileManager.default.removeItem(at: root) }
        do {
            web.load(URLRequest(url: profile.localOrigin))
            try await waitFor {
                guard !web.isLoading else { return false }
                return (try? await web.evaluateJavaScript("document.readyState === 'complete' && !!uchiyomiNative.appActions")) as? Bool == true
            }
            bridge.setNavigationLayout(.side)
            try await waitFor { (try? await web.evaluateJavaScript("document.documentElement.getAttribute('data-native-navigation-layout')")) as? String == "side" }
            bridge.setNavigationLayout(.bottom)
            try await waitFor { (try? await web.evaluateJavaScript("document.documentElement.getAttribute('data-native-navigation-layout')")) as? String == "bottom" }
            _ = try await web.evaluateJavaScript("uchiyomiNative.appActions.request('servers'); true")
            try await waitFor { actions == [.servers] }
            XCTAssertFalse(ready, "Opening app controls must not acknowledge cache startup")

            _ = try await web.callAsyncJavaScript("""
                const valid = {version:1,documentID:uchiyomiNative.appActions.documentID,action:'reload'};
                const invalid = [
                  {...valid,version:2}, {...valid,documentID:'invalid'},
                  {...valid,action:'open-url'}, {...valid,unused:'x'.repeat(1024)}
                ];
                for(const message of invalid) window.webkit.messageHandlers.appActions.postMessage(message);
                const iframe=document.createElement('iframe');
                iframe.srcdoc='<script>window.webkit.messageHandlers.appActions.postMessage('+JSON.stringify(valid)+');parent.frameSent=true;<\\/script>';
                document.body.append(iframe);
                return true;
                """, arguments: [:], in: nil, contentWorld: .page)
            try await waitFor { (try? await web.evaluateJavaScript("window.frameSent === true")) as? Bool == true }
            try await Task.sleep(nanoseconds: 150_000_000)
            XCTAssertEqual(actions, [.servers], "Malformed and child-frame messages must not open app controls")

            let retired = try await web.evaluateJavaScript("({version:1,documentID:uchiyomiNative.appActions.documentID,action:'reload'})")
            let oldDocument = try await web.evaluateJavaScript("uchiyomiNative.appActions.documentID") as? String
            bridge.reset(); web.reload()
            try await waitFor {
                guard !web.isLoading, let current = (try? await web.evaluateJavaScript("uchiyomiNative.appActions.documentID")) as? String else { return false }
                return current != oldDocument
            }
            bridge.documentDidFinish()
            try await waitFor { (try? await web.evaluateJavaScript("document.documentElement.getAttribute('data-native-navigation-layout')")) as? String == "bottom" }
            bridge.setNavigationLayout(nil)
            try await waitFor { (try? await web.evaluateJavaScript("document.documentElement.hasAttribute('data-native-navigation-layout')")) as? Bool == false }
            _ = try await web.callAsyncJavaScript("window.webkit.messageHandlers.appActions.postMessage(retired); return true", arguments: ["retired": retired!], in: nil, contentWorld: .page)
            try await Task.sleep(nanoseconds: 100_000_000)
            XCTAssertEqual(actions, [.servers], "A message from a replaced document must not affect the current server")

            _ = try await web.evaluateJavaScript("uchiyomiNative.appActions.request('reload'); true")
            try await waitFor { actions == [.servers, .reload] }
            bridge.retire()
            _ = try await web.evaluateJavaScript("uchiyomiNative.appActions.request('servers'); true")
            try await Task.sleep(nanoseconds: 100_000_000)
            XCTAssertEqual(actions, [.servers, .reload], "Retired views must not open controls")

            let otherOrigin = URL(string: "http://localhost:\(profile.port == 65535 ? 65534 : profile.port + 1)")!
            let other = NativeAppActionsBridge(origin: otherOrigin) { actions.append($0) }
            web.configuration.userContentController.removeScriptMessageHandler(forName: "appActions")
            web.configuration.userContentController.add(other, name: "appActions")
            other.attach(web)
            _ = try await web.evaluateJavaScript("uchiyomiNative.appActions.request('servers'); true")
            try await Task.sleep(nanoseconds: 100_000_000)
            XCTAssertEqual(actions, [.servers, .reload], "An origin with a different gateway port must be rejected")
            other.retire()
            await gateway.stop()
        } catch { await gateway.stop(); throw error }
    }
}

struct AppControlsEmptyVault: CookieVault {
    func read() -> Data? { nil }
    func write(_ data: Data) {}
}

@MainActor
private final class AppControlsLoadGate: NSObject, WKScriptMessageHandler, WKNavigationDelegate {
    let earlyMessage = XCTestExpectation(description: "early script message")
    let frameRequested = XCTestExpectation(description: "load-blocking iframe requested")
    let finished = XCTestExpectation(description: "main navigation finished")
    let layoutApplied = XCTestExpectation(description: "finished document received native layout")
    var navigation: WKNavigation?
    private(set) var events: [String] = []
    private var allowFrame: ((WKNavigationActionPolicy) -> Void)?
    private let documentDidFinish: () -> Void

    init(documentDidFinish: @escaping () -> Void) { self.documentDidFinish = documentDidFinish }

    func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction,
                 decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
        guard action.targetFrame?.isMainFrame == false, action.request.url?.query == "app-controls-load-gate" else {
            decisionHandler(.allow); return
        }
        allowFrame = decisionHandler
        events.append("frame requested")
        frameRequested.fulfill()
    }

    func releaseFrame() {
        let decision = allowFrame
        allowFrame = nil
        decision?(.allow)
    }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        guard navigation === self.navigation else { return }
        events.append("didFinish")
        documentDidFinish()
        finished.fulfill()
    }

    func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage) {
        guard message.frameInfo.isMainFrame, let event = message.body as? String else { return }
        events.append(event)
        if event == "early" {
            XCTAssertTrue(message.webView?.isLoading == true, "Native must receive the envelope during navigation")
            earlyMessage.fulfill()
        }
        if event == "layout" { layoutApplied.fulfill() }
    }
}

struct AppControlsPage: AssetFetching {
    private let paths = ["/index.html", "/downloads/index.html", "/reader/index.html", "/index.txt", "/downloads/index.txt", "/reader/index.txt", "/_next/static/reader.js"]
    private let bytes = Data("""
        <!doctype html><meta name=viewport content='width=device-width,initial-scale=1'><h1>App controls fixture</h1><script>
        const mode = new URLSearchParams(location.search).get('ack');
        if (mode) {
          const message = mode === 'retired' ? JSON.parse(sessionStorage.retired)
            : {version:1,documentID:uchiyomiNative.appActions.documentID,action:'controls-ready'};
          // Capture the envelope in its own document, before any later navigation
          // can retire an asynchronous native JavaScript evaluation.
          if (mode === 'current') sessionStorage.retired = JSON.stringify(message);
          const frame = document.createElement('iframe');
          frame.hidden = true;
          frame.src = '/index.txt?app-controls-load-gate';
          document.body.append(frame);
          const layout = new MutationObserver(() => {
            if (document.documentElement.dataset.nativeNavigationLayout === 'side') {
              layout.disconnect();
              window.webkit.messageHandlers.fixtureLoading.postMessage('layout');
            }
          });
          layout.observe(document.documentElement, { attributes: true, attributeFilter: ['data-native-navigation-layout'] });
          window.webkit.messageHandlers.appActions.postMessage(message);
          window.webkit.messageHandlers.fixtureLoading.postMessage('early');
        }
        </script>
        """.utf8)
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

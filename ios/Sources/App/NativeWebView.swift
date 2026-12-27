import WebKit
import UIKit

@MainActor
enum NativeWebView {
    static func removeStore(for id: UUID) async throws {
        // A server can be forgotten before the first reader opens. Initialize WebKit's main
        // run loop before the named store removal dispatches back from its I/O queue (iOS 27.2).
        _ = WKWebsiteDataStore.default()
        // WebKit's process shutdown can outlive the final WKWebView reference. Deletion is
        // idempotent; retry briefly, but keep the profile listed if removal still fails.
        for attempt in 0..<3 {
            do {
                try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<Void, Error>) in
                    WKWebsiteDataStore.remove(forIdentifier: id) { error in
                        if let error { continuation.resume(throwing: error) }
                        else { continuation.resume() }
                    }
                }
                return
            } catch {
                if attempt == 2 { throw error }
                try await Task.sleep(nanoseconds: 200_000_000)
            }
        }
    }
    static func installGatewayCookie(_ policy: GatewayPolicy, in store: WKWebsiteDataStore) async {
        let cookie = HTTPCookie(properties: [.name: policy.cookieName, .value: policy.token,
            .domain: "localhost", .path: "/", HTTPCookiePropertyKey("HttpOnly"): "TRUE", HTTPCookiePropertyKey("SameSite"): "Strict"])!
        await store.httpCookieStore.setCookie(cookie)
    }

    static func make(profile: ServerProfile, policy: GatewayPolicy, appActions: NativeAppActionsBridge? = nil, navigation: NativeNavigationBridge? = nil, serverSignIn: ServerSignInBridge? = nil, onReady: @escaping () -> Void = {}) async throws -> WKWebView {
        let configuration = WKWebViewConfiguration()
        configuration.websiteDataStore = WKWebsiteDataStore(forIdentifier: profile.id)
        configuration.limitsNavigationsToAppBoundDomains = true
        let marker: [String: Any] = ["platform": "ios", "protocolVersion": 2, "serverOrigin": profile.origin.absoluteString]
        serverSignIn?.install(in: configuration.userContentController)
        let json = String(data: try JSONSerialization.data(withJSONObject: marker), encoding: .utf8)!
        let controls = (appActions == nil ? "" : NativeAppActionsBridge.script) + (navigation == nil ? "" : NativeNavigationBridge.script)
        let optionalControls = (appActions == nil ? "" : ", appActions") + (navigation == nil ? "" : ", navigation") + (serverSignIn == nil ? "" : ", serverSignIn: Object.freeze({version: 1, hostedOnly: true})")
        let script = """
            (() => {
              \(controls)
              const host = Object.assign(\(json), {ready:()=>window.webkit.messageHandlers.readerReady.postMessage(null)\(optionalControls)});
              if (location.origin === '\(profile.localOrigin.absoluteString)' && host.serverOrigin.startsWith('https://')) {
                host.offlineTransfers = Object.freeze({version: 1, batchStatus: true});
              }
              Object.defineProperty(window, 'uchiyomiNative', {value:Object.freeze(host), writable:false, configurable:false});
            })();
            """
        configuration.userContentController.add(NativeReadyHandler(origin: profile.localOrigin, ready: onReady), name: "readerReady")
        if let appActions { configuration.userContentController.add(appActions, name: "appActions") }
        if let navigation { configuration.userContentController.add(navigation, name: "navigation") }
        configuration.userContentController.addUserScript(WKUserScript(source: script, injectionTime: .atDocumentStart, forMainFrameOnly: true))
        await installGatewayCookie(policy, in: configuration.websiteDataStore)
        let view = WKWebView(frame: .zero, configuration: configuration)
        serverSignIn?.attach(view)
        appActions?.attach(view)
        navigation?.attach(view)
        view.allowsBackForwardNavigationGestures = true
        view.isOpaque = false
        view.backgroundColor = .systemBackground
        #if DEBUG
        view.isInspectable = true
        #endif
        return view
    }
}

@MainActor
private final class NativeReadyHandler: NSObject, WKScriptMessageHandler {
    let origin: URL
    let ready: () -> Void
    init(origin: URL, ready: @escaping () -> Void) { self.origin = origin; self.ready = ready }
    func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
        guard message.frameInfo.isMainFrame, let url = message.frameInfo.request.url,
              url.scheme == origin.scheme, url.host == origin.host, url.port == origin.port else { return }
        ready()
    }
}

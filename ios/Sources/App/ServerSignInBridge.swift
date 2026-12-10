import AuthenticationServices
import WebKit

/// Only a trusted tap in the current local main document can present a browser for this profile.
@MainActor
final class ServerSignInBridge: NSObject, WKScriptMessageHandler {
    static let world = WKContentWorld.world(name: "UchiyomiServerSignIn")
    static let handler = "serverSignIn"
    static let gestureScript = """
        const documentID = crypto.randomUUID();
        globalThis.signInDocumentID = documentID;
        document.addEventListener('click', event => {
          if (!event.isTrusted || event.button !== 0) return;
          const button = event.target.closest?.('button[type="button"][data-uchiyomi-server-sign-in]');
          if (button && !button.disabled) window.webkit.messageHandlers.serverSignIn.postMessage(documentID);
        }, true);
        """

    private let profile: ServerProfile
    private let client: RemoteClient
    private let isActive: () -> Bool
    private let didFinish: (Bool) -> Void
    private weak var webView: WKWebView?
    private var attemptID: UUID?
    private var browser: ASWebAuthenticationSession?
    private var anchor: BrowserAnchor?
    private var task: Task<Void, Never>?

    init(profile: ServerProfile, client: RemoteClient, isActive: @escaping () -> Bool, didFinish: @escaping (Bool) -> Void) {
        self.profile = profile
        self.client = client
        self.isActive = isActive
        self.didFinish = didFinish
    }

    func install(in controller: WKUserContentController) {
        controller.add(self, contentWorld: Self.world, name: Self.handler)
        controller.addUserScript(WKUserScript(source: Self.gestureScript, injectionTime: .atDocumentStart,
                                               forMainFrameOnly: true, in: Self.world))
    }

    func attach(_ webView: WKWebView) { self.webView = webView }

    func cancel() {
        attemptID = nil
        task?.cancel()
        task = nil
        browser?.cancel()
        browser = nil
        anchor = nil
    }

    func retire() { cancel(); webView = nil }

    private func isLocal(_ url: URL?) -> Bool {
        guard let url else { return false }
        return url.scheme == "http" && url.host == "localhost" && url.port == Int(profile.port)
    }

    private func isCurrent(_ id: UUID, document: String) async -> Bool {
        guard attemptID == id, isActive(), let webView, isLocal(webView.url), !webView.isLoading else { return false }
        let current = try? await webView.callAsyncJavaScript("""
            return globalThis.signInDocumentID === documentID &&
                !!document.querySelector('button[type="button"][data-uchiyomi-server-sign-in]:enabled');
            """, arguments: ["documentID": document], in: nil, contentWorld: Self.world)
        return current as? Bool == true && attemptID == id && isActive() && self.webView === webView &&
            isLocal(webView.url) && !webView.isLoading
    }

    func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
        guard attemptID == nil, isActive(), let webView, message.webView === webView, message.world == Self.world,
              message.frameInfo.isMainFrame, isLocal(message.frameInfo.request.url), isLocal(webView.url),
              !webView.isLoading, let document = message.body as? String, UUID(uuidString: document) != nil else { return }
        let id = UUID()
        attemptID = id
        task = Task { [weak self] in
            guard let self else { return }
            guard await self.isCurrent(id, document: document), let window = self.webView?.window else {
                if self.attemptID == id { self.cancel() }
                return
            }
            do {
                let attempt = try MobileSignIn(origin: self.profile.origin)
                let completion: ASWebAuthenticationSession.CompletionHandler = { [weak self] url, error in
                    Task { @MainActor in
                        guard let self, self.attemptID == id else { return }
                        self.browser = nil
                        self.anchor = nil
                        if (error as? ASWebAuthenticationSessionError)?.code == .canceledLogin {
                            self.cancel()
                            return
                        }
                        guard error == nil, let url else { self.fail(id); return }
                        self.task = Task { await self.finish(id, attempt: attempt, document: document, url: url) }
                    }
                }
                let session: ASWebAuthenticationSession
                if #available(iOS 17.4, *) {
                    session = ASWebAuthenticationSession(url: attempt.browserURL, callback: .customScheme(MobileSignIn.scheme), completionHandler: completion)
                } else {
                    session = ASWebAuthenticationSession(url: attempt.browserURL, callbackURLScheme: MobileSignIn.scheme, completionHandler: completion)
                }
                self.anchor = BrowserAnchor(window: window)
                self.browser = session
                session.presentationContextProvider = self.anchor
                if !session.start() { self.fail(id) }
            } catch { self.fail(id) }
        }
    }

    private func finish(_ id: UUID, attempt: MobileSignIn, document: String, url: URL) async {
        defer { if attemptID == id { cancel() } }
        do {
            guard await isCurrent(id, document: document), let code = try attempt.code(from: url) else { return }
            let cookies = try await client.exchangeMobileCode(code, verifier: attempt.verifier)
            // A profile switch or a document replacement invalidates this attempt even while the POST is in flight.
            guard await isCurrent(id, document: document) else { return }
            try client.commitMobileSession(cookies)
            didFinish(true)
            webView?.load(URLRequest(url: profile.localOrigin))
        } catch { fail(id) }
    }

    private func fail(_ id: UUID) {
        guard attemptID == id else { return }
        cancel()
        didFinish(false)
    }
}

@MainActor
private final class BrowserAnchor: NSObject, ASWebAuthenticationPresentationContextProviding {
    private let window: UIWindow
    init(window: UIWindow) { self.window = window }
    func presentationAnchor(for session: ASWebAuthenticationSession) -> ASPresentationAnchor { window }
}

import AuthenticationServices
import WebKit

/// Web content can report a signed-out screen. Only the native button can start authentication.
@MainActor
final class ServerSignInBridge: NSObject, WKScriptMessageHandler {
    static let world = WKContentWorld.world(name: "UchiyomiServerSignIn")
    static let handler = "serverSignIn"
    static let observationScript = """
        (() => {
          const documentID = crypto.randomUUID();
          const marker = '[data-uchiyomi-hosted-sign-in]';
          const wall = 'img[src="/art/login-wall.webp"]';
          // Protocol-2 exports before the explicit marker share this anonymous LoginScreen backdrop,
          // including first-run setup, registration, and the second-factor step.
          function signedOutRoot() {
            const explicit = document.querySelector(marker);
            if (explicit) return explicit;
            const root = document.querySelector(wall)?.parentElement?.parentElement;
            return root?.matches('.min-h-screen-d') && root.querySelector(':scope > .fx-grain') &&
                root.querySelector(':scope > .fx-vignette') ? root : null;
          }
          globalThis.uchiyomiSignInDocument = () => signedOutRoot() ? documentID : null;
          let last = null;
          function update() {
            const root = signedOutRoot();
            if (root === last) return;
            if (last) last.inert = false;
            last = root;
            if (root) root.inert = true;
            window.webkit.messageHandlers.serverSignIn.postMessage(documentID);
          }
          const selector = marker + ',' + wall;
          new MutationObserver(records => {
            if (last || records.some(r => r.type === 'attributes' ? r.target.matches(selector) :
                [...r.addedNodes].some(n => n.nodeType === 1 && (n.matches(selector) || n.querySelector(selector))))) update();
          }).observe(document, {subtree: true, childList: true, attributes: true, attributeFilter: ['src', 'data-uchiyomi-hosted-sign-in']});
          update();
        })();
        """

    private let profile: ServerProfile
    private let client: RemoteClient
    private let isActive: () -> Bool
    private let probe: (URL) async -> ServerSignInAvailability
    private let availabilityChanged: (ServerSignInAvailability?) -> Void
    private var availability: ServerSignInAvailability? {
        didSet { if oldValue != availability { availabilityChanged(availability) } }
    }
    private var document: String?
    private var observation = UUID()
    private var probeTask: Task<Void, Never>?
    private let didFinish: (Bool) -> Void
    private weak var webView: WKWebView?
    private var attemptID: UUID?
    private var browser: ASWebAuthenticationSession?
    private var anchor: BrowserAnchor?
    private var task: Task<Void, Never>?

    init(profile: ServerProfile, client: RemoteClient, isActive: @escaping () -> Bool,
         probe: @escaping (URL) async -> ServerSignInAvailability = { await ServerSignInAvailability.check($0) },
         availabilityChanged: @escaping (ServerSignInAvailability?) -> Void, didFinish: @escaping (Bool) -> Void) {
        self.profile = profile
        self.client = client
        self.probe = probe
        self.availabilityChanged = availabilityChanged
        self.isActive = isActive
        self.didFinish = didFinish
    }

    func install(in controller: WKUserContentController) {
        controller.add(self, contentWorld: Self.world, name: Self.handler)
        controller.addUserScript(WKUserScript(source: Self.observationScript, injectionTime: .atDocumentStart,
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

    func resetDocument() {
        observation = UUID()
        setDocument(nil)
    }

    func retire() { resetDocument(); webView = nil }

    private func isLocal(_ url: URL?) -> Bool {
        guard let url else { return false }
        return url.scheme == "http" && url.host == "localhost" && url.port == Int(profile.port)
    }

    private func isCurrent(_ id: UUID, document: String) async -> Bool {
        guard attemptID == id, isActive(), let webView, isLocal(webView.url), !webView.isLoading else { return false }
        let current = try? await webView.callAsyncJavaScript("""
            return globalThis.uchiyomiSignInDocument?.() === documentID;
            """, arguments: ["documentID": document], in: nil, contentWorld: Self.world)
        return current as? Bool == true && attemptID == id && isActive() && self.webView === webView &&
            isLocal(webView.url) && !webView.isLoading
    }

    func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
        guard let webView, message.webView === webView, message.world == Self.world,
              message.frameInfo.isMainFrame, isLocal(message.frameInfo.request.url), isLocal(webView.url),
              let document = message.body as? String, UUID(uuidString: document) != nil else { return }
        // A message wakes us up; it never tells us which document is signed out.
        documentDidFinish()
    }

    func documentDidFinish() {
        guard let webView, isLocal(webView.url), !webView.isLoading else { return }
        let observation = UUID()
        self.observation = observation
        Task { [weak self, weak webView] in
            guard let self, let webView else { return }
            let current = try? await webView.callAsyncJavaScript(
                "return globalThis.uchiyomiSignInDocument?.() ?? null",
                arguments: [:], in: nil, contentWorld: Self.world)
            guard self.observation == observation, self.webView === webView,
                  self.isLocal(webView.url), !webView.isLoading else { return }
            self.setDocument(current as? String)
        }
    }

    private func setDocument(_ newValue: String?) {
        guard document != newValue else { return }
        cancel()
        probeTask?.cancel()
        document = newValue
        if newValue == nil { availability = nil }
        else { checkAvailability() }
    }

    func checkAvailability() {
        guard let document else { return }
        probeTask?.cancel()
        availability = .checking
        probeTask = Task { [weak self] in
            guard let self else { return }
            let result = await self.probe(self.profile.origin)
            guard !Task.isCancelled, self.document == document else { return }
            self.availability = result
        }
    }

    func start() {
        guard attemptID == nil, isActive(), availability == .available, let document else { return }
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

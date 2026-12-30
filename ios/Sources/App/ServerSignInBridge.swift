import AuthenticationServices
import WebKit

/// Only the native button can start sign-in. A trusted tap in an active reader can
/// open passkey management, which never accepts a login code or changes the reader session.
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

          // Page JS obtains the opaque request asynchronously. Keep the tap, element
          // identity and attempt ID in this main document's isolated world.
          let setup = null;
          const addMarker = 'data-uchiyomi-add-passkey', removeMarker = 'data-uchiyomi-remove-passkey';
          function accountAction(button) {
            if (!button?.isConnected || button.ownerDocument !== document ||
                (location.pathname !== '/profile/' && location.pathname !== '/profile')) return null;
            const add = button.hasAttribute(addMarker), remove = button.hasAttribute(removeMarker);
            if (add === remove || !document.querySelector('#signed-in') || signedOutRoot()) return null;
            return add ? 'add' : 'remove';
          }
          function current() {
            return setup && location.href === setup.href && accountAction(setup.button) === setup.action &&
              (!setup.request || setup.request === setup.button.dataset.passkeyRequest);
          }
          function clear() {
            watch.disconnect();
            const old = setup;
            setup = null;
            return old;
          }
          function discard() {
            const old = clear();
            if (old?.request) window.webkit.messageHandlers.serverSignIn.postMessage({cancel: old.id});
          }
          function changedTap(r) {
            if ([...r.removedNodes].some(n => n.contains(setup.button))) return true;
            if (r.target !== setup.button) return false;
            if (r.attributeName === addMarker || r.attributeName === removeMarker) return true;
            return r.attributeName === 'data-passkey-request' && r.oldValue && r.oldValue !== setup.button.dataset.passkeyRequest;
          }
          const watch = new MutationObserver(records => {
            if (!current() || records.some(changedTap)) discard();
          });
          window.addEventListener('pagehide', discard);
          window.addEventListener('click', event => {
            if (!event.isTrusted || setup?.request) return;
            const button = event.target.closest('button');
            const action = accountAction(button);
            if (!action || button.disabled || button.dataset.passkeyRequest) return;
            clear();
            const id = crypto.randomUUID();
            setup = {button, action, id, href: location.href, until: performance.now() + 30000};
            watch.observe(document, {subtree: true, childList: true, attributes: true, attributeOldValue: true,
                attributeFilter: ['data-passkey-request', addMarker, removeMarker, 'data-uchiyomi-hosted-sign-in', 'id']});
            setTimeout(() => { if (setup?.id === id && !setup.request) clear(); }, 30000);
          }, true);
          window.addEventListener('uchiyomi:passkey-start', event => {
            if (!current() || event.target !== setup.button || setup.request || performance.now() > setup.until) return;
            const request = setup.button.dataset.passkeyRequest;
            if (!request || !/^[A-Za-z0-9_-]{43}$/.test(request)) return;
            setup.request = request;
            window.webkit.messageHandlers.serverSignIn.postMessage({[setup.action]: setup.id});
          }, true);
          globalThis.uchiyomiPasskey = (id, action) => {
            if (setup?.id !== id || !setup.request || !current()) return null;
            if (action === 'request') return setup.request;
            if (action === 'open') setup.button.dispatchEvent(new Event('uchiyomi:passkey-open', {bubbles: true}));
            else clear().button.dispatchEvent(new CustomEvent('uchiyomi:passkey-result', {detail: action, bubbles: true}));
            return null;
          };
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
    typealias PresentBrowser = @MainActor (WKWebView, URL, @escaping ASWebAuthenticationSession.CompletionHandler) -> (() -> Void)?
    private let present: PresentBrowser
    private var cancelBrowser: (() -> Void)?
    private var passkeyTapID: String?
    private var task: Task<Void, Never>?

    init(profile: ServerProfile, client: RemoteClient, isActive: @escaping () -> Bool,
         probe: @escaping (URL) async -> ServerSignInAvailability = { await ServerSignInAvailability.check($0) },
         present: PresentBrowser? = nil,
         availabilityChanged: @escaping (ServerSignInAvailability?) -> Void, didFinish: @escaping (Bool) -> Void) {
        self.profile = profile
        self.client = client
        self.probe = probe
        self.present = present ?? BrowserAnchor.present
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

    func cancel() { end(.cancelled) }

    private func end(_ result: MobilePasskeyChange.Result) {
        attemptID = nil
        task?.cancel()
        task = nil
        cancelBrowser?()
        cancelBrowser = nil
        if let passkeyTapID {
            notify(passkeyTapID, result.rawValue)
            self.passkeyTapID = nil
        }
    }

    func resetDocument() {
        cancel() // A passkey change has no signed-out document ID to clear.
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
              message.frameInfo.isMainFrame, isLocal(message.frameInfo.request.url), isLocal(webView.url) else { return }
        if let action = message.body as? [String: String], action.count == 1, let (name, id) = action.first {
            if name == "cancel", id == passkeyTapID { cancel() }
            if let change = MobilePasskeyChange.Action(rawValue: name), UUID(uuidString: id) != nil {
                changePasskey(change, tapID: id, in: webView)
            }
            return
        }
        guard let document = message.body as? String, UUID(uuidString: document) != nil else { return }
        // A message wakes us up; it never tells us which document is signed out.
        documentDidFinish()
    }

    private func notify(_ id: String, _ action: String) {
        guard let webView, isLocal(webView.url) else { return }
        webView.callAsyncJavaScript("globalThis.uchiyomiPasskey?.(id, action)",
            arguments: ["id": id, "action": action], in: nil, in: Self.world, completionHandler: nil)
    }

    private func changePasskey(_ action: MobilePasskeyChange.Action, tapID: String, in view: WKWebView) {
        guard tapID != passkeyTapID else { return }
        guard attemptID == nil, document == nil, isActive(), !view.isLoading else {
            notify(tapID, "cancelled")
            return
        }
        let id = UUID()
        attemptID = id
        passkeyTapID = tapID
        task = Task { [weak self, weak view] in
            guard let self, let view else { return }
            // A queued message can belong to a previous page at the same origin.
            let request = try? await view.callAsyncJavaScript(
                "return globalThis.uchiyomiPasskey?.(id, 'request')",
                arguments: ["id": tapID], in: nil, contentWorld: Self.world)
            guard self.attemptID == id else { return }
            guard self.webView === view, self.isLocal(view.url), !view.isLoading,
                  self.isActive(), self.document == nil else { self.cancel(); return }
            guard let request = request as? String,
                  let attempt = try? MobilePasskeyChange(origin: self.profile.origin, request: request, action: action) else {
                self.end(.failed); return
            }
            self.cancelBrowser = self.present(view, attempt.browserURL) { [weak self] url, error in
                Task { @MainActor in
                    guard let self, self.attemptID == id else { return }
                    self.cancelBrowser = nil
                    guard self.isActive(), self.document == nil, let view = self.webView,
                          self.isLocal(view.url), !view.isLoading,
                          (error as? ASWebAuthenticationSessionError)?.code != .canceledLogin else {
                        self.cancel(); return
                    }
                    guard error == nil, let url, let result = try? attempt.result(from: url) else {
                        self.end(.failed); return
                    }
                    self.end(result)
                }
            }
            guard self.cancelBrowser != nil else { self.end(.failed); return }
            self.notify(tapID, "open")
        }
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
            guard await self.isCurrent(id, document: document), let view = self.webView else {
                if self.attemptID == id { self.cancel() }
                return
            }
            do {
                let attempt = try MobileSignIn(origin: self.profile.origin)
                let completion: ASWebAuthenticationSession.CompletionHandler = { [weak self] url, error in
                    Task { @MainActor in
                        guard let self, self.attemptID == id else { return }
                        self.cancelBrowser = nil
                        if (error as? ASWebAuthenticationSessionError)?.code == .canceledLogin {
                            self.cancel()
                            return
                        }
                        guard error == nil, let url else { self.fail(id); return }
                        self.task = Task { await self.finish(id, attempt: attempt, document: document, url: url) }
                    }
                }
                self.cancelBrowser = self.present(view, attempt.browserURL, completion)
                if self.cancelBrowser == nil { self.fail(id) }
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
    static func present(_ view: WKWebView, _ url: URL,
                        _ completion: @escaping ASWebAuthenticationSession.CompletionHandler) -> (() -> Void)? {
        guard let window = view.window else { return nil }
        let session: ASWebAuthenticationSession
        if #available(iOS 17.4, *) {
            session = ASWebAuthenticationSession(url: url, callback: .customScheme(MobileSignIn.scheme), completionHandler: completion)
        } else {
            session = ASWebAuthenticationSession(url: url, callbackURLScheme: MobileSignIn.scheme, completionHandler: completion)
        }
        let anchor = BrowserAnchor(window: window)
        session.presentationContextProvider = anchor
        guard session.start() else { return nil }
        // The presentationContextProvider property is weak.
        return { withExtendedLifetime(anchor) { session.cancel() } }
    }

    private let window: UIWindow
    init(window: UIWindow) { self.window = window }
    func presentationAnchor(for session: ASWebAuthenticationSession) -> ASPresentationAnchor { window }
}

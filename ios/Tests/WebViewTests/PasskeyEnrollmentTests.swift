import AuthenticationServices
import WebKit
import XCTest
@testable import Uchiyomi

@MainActor
final class PasskeyEnrollmentTests: XCTestCase {
    private func waitFor(_ test: () async throws -> Bool) async throws {
        for _ in 0..<200 {
            if try await test() { return }
            try await Task.sleep(nanoseconds: 20_000_000)
        }
        throw ClientError.invalid("Passkey change did not settle.")
    }

    func testSetupIsBoundToTheTappedButtonAndNeverCommitsASession() async throws {
        try await verifyChange(.add)
    }

    func testRemovalIsBoundToTheTappedButtonAndNeverCommitsASession() async throws {
        try await verifyChange(.remove)
    }

    private func verifyChange(_ action: MobilePasskeyChange.Action) async throws {
        let successResult = action == .add ? "added" : "removed"
        let wrongResult = action == .add ? "removed" : "added"
        let marker = "data-uchiyomi-\(action.rawValue)-passkey"
        let otherMarker = action == .add ? "data-uchiyomi-remove-passkey" : "data-uchiyomi-add-passkey"
        let profile = ServerProfile(id: UUID(), origin: URL(string: "https://reader.example:8443")!, port: 53054)
        let client = try RemoteClient(origin: profile.origin, vault: NoWrites())
        var active = true, canPresent = true
        typealias Sheet = (url: URL, reply: ASWebAuthenticationSession.CompletionHandler)
        var presented: Sheet?
        var cancellations = 0
        let bridge = ServerSignInBridge(profile: profile, client: client, isActive: { active }, probe: { _ in .available },
            present: { _, url, reply in
                guard canPresent else { return nil }
                XCTAssertNil(presented, "Only one sheet can open for a tap")
                presented = (url, reply)
                return { cancellations += 1 }
            }, availabilityChanged: { _ in }) { _ in XCTFail("Passkey changes cannot sign in") }
        let web = try await NativeWebView.make(profile: profile, policy: GatewayPolicy(profile: profile, token: "test"), serverSignIn: bridge)
        defer { bridge.retire(); web.stopLoading(); client.cancel() }
        let account = URL(string: "/profile/?tab=account", relativeTo: profile.localOrigin)!.absoluteURL
        let controller = web.configuration.userContentController
        let world = ServerSignInBridge.world, handler = ServerSignInBridge.handler
        let fixture = """
            <main id="signed-in"><button \(marker)>\(action.rawValue)</button></main>
            <script>
            window.results = [];
            document.addEventListener('uchiyomi:passkey-open', event => results.push('open'));
            document.addEventListener('uchiyomi:passkey-result', event => results.push(event.detail));
            window.requestSetup = (request = 'A'.repeat(43)) => {
              const button = document.querySelector('button');
              delete button.dataset.passkeyRequest;
              button.click();
              button.disabled = true;
              button.dataset.passkeyRequest = request;
              button.dispatchEvent(new Event('uchiyomi:passkey-start'));
              button.disabled = false;
              return true;
            };
            </script>
            """
        func evaluate(_ expression: String) async throws -> Any? {
            try await web.evaluateJavaScript(expression)
        }
        func load(_ url: URL) async throws {
            web.loadHTMLString(fixture, baseURL: url)
            try await waitFor {
                guard !web.isLoading, web.url == url else { return false }
                return (try? await evaluate("typeof requestSetup === 'function'")) as? Bool == true
            }
        }
        func expect(_ results: [String]) async throws {
            try await waitFor { try await evaluate("results") as? [String] == results }
        }
        func open() async throws -> Sheet {
            presented = nil
            _ = try await evaluate("results = []; requestSetup()")
            try await expect(["open"])
            return try XCTUnwrap(presented)
        }
        func callback(_ sheet: Sheet, result: String? = nil) throws -> URL {
            var parts = try XCTUnwrap(URLComponents(url: sheet.url, resolvingAgainstBaseURL: false))
            var fragment = URLComponents()
            fragment.percentEncodedQuery = parts.percentEncodedFragment
            parts.fragment = nil
            XCTAssertEqual(parts.string, "\(profile.origin)/mobile-passkey/")
            let fields = try XCTUnwrap(fragment.queryItems)
            XCTAssertEqual(fields.first { $0.name == "request" }?.value, String(repeating: "A", count: 43))
            let state = try XCTUnwrap(fields.first { $0.name == "state" }?.value)
            return try XCTUnwrap(URL(string: "com.uchiyomi.reader:/mobile-passkey?result=\(result ?? successResult)&state=\(state)&iss=\(profile.origin)"))
        }

        // Drain this handler's message queue after each rejected tap instead of sleeping
        // and hoping a wrongly accepted tap would already have presented a sheet.
        controller.removeScriptMessageHandler(forName: handler, contentWorld: world)
        controller.addScriptMessageHandler(RejectRequests(), contentWorld: world, name: handler)
        func rejected(_ script: String) async throws {
            _ = try await evaluate(script)
            _ = try await web.callAsyncJavaScript("return window.webkit.messageHandlers.serverSignIn.postMessage('checkpoint')",
                                                  arguments: [:], in: nil, contentWorld: world)
        }
        try await load(account)
        let capability = try await evaluate("""
            Object.isFrozen(uchiyomiNative.passkeyEnrollment) && uchiyomiNative.passkeyEnrollment.version === 1 &&
            Object.isFrozen(uchiyomiNative.passkeyManagement) && uchiyomiNative.passkeyManagement.version === 1 &&
            !window.uchiyomiPasskey && !window.webkit?.messageHandlers?.serverSignIn
            """)
        XCTAssertEqual(capability as? Bool, true)
        try await rejected("requestSetup()") // Synthetic page clicks cannot present a sheet.

        // WKWebView cannot synthesize a trusted tap. From here on, replace only
        // the user gesture check in the test's isolated world, never in app code.
        controller.removeAllUserScripts()
        let tapped = ServerSignInBridge.observationScript.replacingOccurrences(of: "!event.isTrusted", with: "false")
        controller.addUserScript(WKUserScript(source: tapped, injectionTime: .atDocumentStart,
                                              forMainFrameOnly: true, in: ServerSignInBridge.world))
        try await load(account)
        try await rejected("requestSetup('bad request')")
        try await rejected("document.querySelector('button').setAttribute('\(otherMarker)', ''); requestSetup()")
        try await rejected("""
            document.querySelector('button').removeAttribute('\(otherMarker)');
            document.querySelector('main').setAttribute('data-uchiyomi-hosted-sign-in','');
            requestSetup()
            """)

        controller.removeScriptMessageHandler(forName: handler, contentWorld: world)
        controller.add(bridge, contentWorld: world, name: handler)
        try await load(account)
        let first = try await open()
        _ = try await evaluate("document.querySelector('button').dispatchEvent(new Event('uchiyomi:passkey-start'))")
        let success = try callback(first)
        first.reply(success, nil)
        try await expect(["open", successResult])
        XCTAssertEqual(web.url, account)

        let second = try await open()
        second.reply(success, nil) // Previous state.
        try await expect(["open", "failed"])
        let mismatched = try await open()
        mismatched.reply(try callback(mismatched, result: wrongResult), nil)
        try await expect(["open", "failed"])
        let cancelled = try await open()
        cancelled.reply(nil, ASWebAuthenticationSessionError(.canceledLogin))
        try await expect(["open", "cancelled"])

        func discardAfter(_ mutation: String) async throws {
            let sheet = try await open()
            let before = cancellations
            _ = try await evaluate(mutation)
            try await waitFor { cancellations == before + 1 }
            sheet.reply(try callback(sheet), nil)
            try await expect(["open"])
        }
        try await discardAfter("document.querySelector('button').dataset.passkeyRequest = 'B'.repeat(43)")
        try await discardAfter("document.querySelector('button').remove(); true")
        try await load(account)
        try await discardAfter("""
            document.querySelector('button').removeAttribute('\(marker)');
            document.querySelector('button').setAttribute('\(otherMarker)', '');
            true
            """)

        try await load(account)
        active = false
        _ = try await evaluate("requestSetup()")
        try await expect(["cancelled"])
        active = true
        canPresent = false
        _ = try await evaluate("requestSetup()")
        try await expect(["cancelled", "failed"])
        canPresent = true
        let reset = try await open()
        let beforeReset = cancellations
        bridge.resetDocument()
        XCTAssertEqual(cancellations, beforeReset + 1)
        reset.reply(try callback(reset), nil)
        try await expect(["open", "cancelled"])
    }

    private final class RejectRequests: NSObject, WKScriptMessageHandlerWithReply {
        func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage,
                                   replyHandler: @escaping (Any?, String?) -> Void) {
            // A document ID or a checkpoint is a string. Action messages are dictionaries.
            XCTAssertTrue(message.body is String, "A blocked tap requested a sheet: \(message.body)")
            replyHandler(true, nil)
        }
    }

    private struct NoWrites: CookieVault {
        func read() -> Data? { nil }
        func write(_ data: Data) { XCTFail("Passkey changes cannot change the app's saved cookies") }
    }
}

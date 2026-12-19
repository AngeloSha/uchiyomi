import XCTest
import WebKit
@testable import Uchiyomi

@MainActor
final class ServerSignInBridgeTests: XCTestCase {
    private func waitFor(_ test: () async throws -> Bool) async throws {
        for _ in 0..<200 {
            if try await test() { return }
            try await Task.sleep(nanoseconds: 20_000_000)
        }
        throw ClientError.invalid("Sign-in presentation did not settle.")
    }

    // Reintroduce by offering sign-in without asking the isolated-world probe (signedOutRoot) for the current document,
    // e.g. calling setDocument straight from userContentController: a signed-in or replaced page would show Sign in.
    func testCachedAndCurrentReadersOnlyOfferNativeSignInWhenAnonymous() async throws {
        let profile = ServerProfile(id: UUID(), origin: URL(string: "https://reader.example:8443")!, port: 53055)
        let client = try RemoteClient(origin: profile.origin, vault: AppControlsEmptyVault())
        var availability: ServerSignInAvailability?
        var next = ServerSignInAvailability.updateRequired
        var checks = 0
        var delay = false
        var replies = 0
        var pending: CheckedContinuation<ServerSignInAvailability, Never>?
        let bridge = ServerSignInBridge(profile: profile, client: client, isActive: { true }, probe: { origin in
            XCTAssertEqual(origin, profile.origin)
            checks += 1
            defer { replies += 1 }
            if delay { return await withCheckedContinuation { pending = $0 } }
            return next
        }, availabilityChanged: { availability = $0 }) { _ in XCTFail("No browser interaction was requested") }
        let web = try await NativeWebView.make(profile: profile, policy: GatewayPolicy(profile: profile, token: "test"), serverSignIn: bridge)
        defer { bridge.retire(); client.cancel() }
        web.loadHTMLString("<main>Saved downloads</main>", baseURL: profile.localOrigin)
        try await waitFor { (try? await web.evaluateJavaScript("document.readyState === 'complete' && document.querySelector('main') !== null")) as? Bool == true }
        bridge.documentDidFinish()
        func replace(_ html: String) async throws {
            _ = try await web.callAsyncJavaScript("document.body.innerHTML = html; return true",
                                                  arguments: ["html": html], in: nil, contentWorld: .page)
        }
        let capabilities = try await web.evaluateJavaScript("""
            Object.isFrozen(uchiyomiNative.serverSignIn) && uchiyomiNative.serverSignIn.hostedOnly === true &&
            uchiyomiNative.serverSignIn.version === 1 && !window.webkit?.messageHandlers?.serverSignIn &&
            !window.uchiyomiSignInDocument && !uchiyomiNative.serverSignIn.start
            """)
        XCTAssertEqual(capabilities as? Bool, true)
        // The native app must not replace an account settings screen with a password editor.
        try await replace("<main>Account settings <input type='password'><img src='/art/login-wall.webp'></main>")
        let signedOut = try await web.callAsyncJavaScript("return !!globalThis.uchiyomiSignInDocument()",
                                                          arguments: [:], in: nil, contentWorld: ServerSignInBridge.world)
        XCTAssertEqual(signedOut as? Bool, false)
        XCTAssertEqual(checks, 0)
        // Frozen pre-marker protocol-2 markup, with either its registration or its sign-in form.
        try await replace("""
            <div class="min-h-screen-d"><div><img src="/art/login-wall.webp"></div>
            <div class="fx-grain"></div><div class="fx-vignette"></div><form><input type="password"></form></div>
            """)
        try await waitFor { availability == .updateRequired }
        let inert = try await web.evaluateJavaScript("document.querySelector('form').closest('[inert]') !== null")
        XCTAssertEqual(inert as? Bool, true)
        next = .unavailable
        bridge.checkAvailability()
        try await waitFor { availability == .unavailable }
        next = .available
        bridge.checkAvailability()
        try await waitFor { availability == .available }
        try await replace("<main>Saved downloads</main>")
        try await waitFor { availability == nil }
        XCTAssertEqual(checks, 3)
        try await replace("<main data-uchiyomi-hosted-sign-in></main>")
        try await waitFor { availability == .available }
        try await replace("<main>Your library</main>")
        try await waitFor { availability == nil }
        XCTAssertEqual(checks, 4)
        // A server capability response arriving after session recovery cannot cover the reader.
        delay = true
        try await replace("<main data-uchiyomi-hosted-sign-in></main>")
        try await waitFor { pending != nil && availability == .checking }
        try await replace("<main>Recovered library session</main>")
        try await waitFor { availability == nil }
        pending?.resume(returning: .updateRequired)
        try await waitFor { replies == 5 }
        XCTAssertNil(availability)
    }
}

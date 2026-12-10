import XCTest
import WebKit
@testable import Uchiyomi

@MainActor
final class ServerSignInBridgeTests: XCTestCase {
    func testPageCanDiscoverCapabilityButCannotStartBrowserProgrammatically() async throws {
        let profile = ServerProfile(id: UUID(), origin: URL(string: "https://reader.example")!, port: 53055)
        let client = try RemoteClient(origin: profile.origin, vault: AppControlsEmptyVault())
        let bridge = ServerSignInBridge(profile: profile, client: client, isActive: { true }) { _ in XCTFail("Unexpected sign-in request") }
        let web = try await NativeWebView.make(profile: profile, policy: GatewayPolicy(profile: profile, token: "test"), serverSignIn: bridge)
        defer { bridge.retire(); client.cancel() }
        // Record in the protected world so even a rejected synthetic click is visible to the test.
        let controller = web.configuration.userContentController
        let recorder = GestureRecorder()
        controller.removeScriptMessageHandler(forName: ServerSignInBridge.handler, contentWorld: ServerSignInBridge.world)
        controller.add(recorder, contentWorld: ServerSignInBridge.world, name: ServerSignInBridge.handler)
        web.loadHTMLString("<button type='button' data-uchiyomi-server-sign-in>Sign in</button>", baseURL: profile.localOrigin)
        for _ in 0..<200 {
            if !web.isLoading, (try? await web.evaluateJavaScript("!!document.querySelector('button')")) as? Bool == true { break }
            try await Task.sleep(nanoseconds: 20_000_000)
        }
        let result = try await web.callAsyncJavaScript("""
            const button = document.querySelector('button');
            button.click();
            button.dispatchEvent(new MouseEvent('click', {bubbles: true}));
            return Object.isFrozen(window.uchiyomiNative.serverSignIn) && window.uchiyomiNative.serverSignIn.version === 1 &&
                !window.webkit?.messageHandlers?.serverSignIn && !window.signInDocumentID;
            """, arguments: [:], in: nil, contentWorld: .page)
        XCTAssertEqual(result as? Bool, true)
        // A message posted from the same isolated world acts as a fence after both simulated clicks.
        _ = try await web.callAsyncJavaScript("""
            window.webkit.messageHandlers.serverSignIn.postMessage('finished');
            return true;
            """, arguments: [:], in: nil, contentWorld: ServerSignInBridge.world)
        for _ in 0..<100 where !recorder.messages.contains("finished") {
            try await Task.sleep(nanoseconds: 10_000_000)
        }
        XCTAssertEqual(recorder.messages, ["finished"])
    }
}

@MainActor
private final class GestureRecorder: NSObject, WKScriptMessageHandler {
    var messages: [String] = []
    func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
        if let message = message.body as? String { messages.append(message) }
    }
}

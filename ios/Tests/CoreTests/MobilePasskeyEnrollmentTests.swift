import Foundation
import Testing
@testable import UchiyomiCore

struct MobilePasskeyChangeTests {
    private let origin = URL(string: "https://reader.example:8443")!
    private let request = String(repeating: "X", count: 41) + "-_"

    private func state(of attempt: MobilePasskeyChange) throws -> String {
        let parts = try #require(URLComponents(url: attempt.browserURL, resolvingAgainstBaseURL: false))
        #expect(parts.scheme == "https" && parts.host == "reader.example" && parts.port == 8443)
        #expect(parts.path == "/mobile-passkey/" && parts.query == nil)
        var fragment = URLComponents()
        fragment.percentEncodedQuery = parts.percentEncodedFragment
        let fields = try #require(fragment.queryItems)
        #expect(fields.count == 2 && fields.contains(URLQueryItem(name: "request", value: request)))
        let state = try #require(fields.first { $0.name == "state" }?.value)
        #expect(state.wholeMatch(of: #/[A-Za-z0-9_-]{43}/#) != nil)
        return state
    }

    @Test func rejectsInvalidOriginsAndRequests() {
        for address in ["http://reader.example", "https://reader.example/other", "https://reader.example?state=old",
                        "https://reader.example#old", "https://name@reader.example"] {
            #expect(throws: (any Error).self) { try MobilePasskeyChange(origin: URL(string: address)!, request: request, action: .add) }
        }
        for token in [String(request.dropFirst()), request + "x", String(request.dropLast()) + "&"] {
            #expect(throws: (any Error).self) { try MobilePasskeyChange(origin: origin, request: token, action: .remove) }
        }
    }

    @Test(arguments: [MobilePasskeyChange.Action.add, .remove])
    func onlyAResultForThisSheetAndActionIsAccepted(action: MobilePasskeyChange.Action) throws {
        let attempt = try MobilePasskeyChange(origin: origin, request: request, action: action)
        let other = try MobilePasskeyChange(origin: origin, request: request, action: action)
        let state = try state(of: attempt)
        #expect(try self.state(of: other) != state)
        let endpoint = "com.uchiyomi.reader:/mobile-passkey"
        let context = "state=\(state)&iss=https%3A%2F%2Freader.example%3A8443"
        let success: MobilePasskeyChange.Result = action == .add ? .added : .removed
        for result in [success, .cancelled, .failed] {
            let url = URL(string: "\(endpoint)?result=\(result.rawValue)&\(context)")!
            #expect(try attempt.result(from: url) == result)
            #expect(throws: (any Error).self) { try other.result(from: url) }
        }
        let wrongAction = action == .add ? "removed" : "added"
        // MobileSignInTests covers the shared scheme, authority, path and fragment checks.
        let valid = "result=\(success.rawValue)&\(context)"
        for invalid in ["com.uchiyomi.reader:/mobile-sign-in?\(valid)", "\(endpoint)?\(valid)&result=cancelled",
                        "\(endpoint)?result=\(success.rawValue)&state=\(state)&state=\(state)",
                        "\(endpoint)?result=\(success.rawValue)&state=\(state)&iss=https://reader.example",
                        "\(endpoint)?result=\(wrongAction)&\(context)",
                        "\(endpoint)?code=\(request)&\(context)", "\(endpoint)?result=unexpected&\(context)"] {
            #expect(throws: (any Error).self) { try attempt.result(from: URL(string: invalid)!) }
        }
    }
}

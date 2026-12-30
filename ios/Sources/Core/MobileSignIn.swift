import CryptoKit
import Foundation

/// Both system sheets return to this app. Match the exact route, random state and
/// selected HTTPS origin before interpreting the route-specific third parameter.
private struct BrowserContext {
    let origin: URL
    let state = randomToken()

    init(origin: URL) throws {
        guard origin.scheme == "https", try ServerProfile.parse(origin.absoluteString) == origin else {
            throw ClientError.invalid("A secure server address is required.")
        }
        self.origin = origin
    }

    static func randomToken() -> String {
        SymmetricKey(size: .bits256).withUnsafeBytes { base64URL(Data($0)) }
    }

    static func base64URL(_ data: Data) -> String {
        data.base64EncodedString().replacingOccurrences(of: "+", with: "-")
            .replacingOccurrences(of: "/", with: "_").replacingOccurrences(of: "=", with: "")
    }

    static func validToken(_ token: String) -> Bool {
        token.utf8.count == 43 && token.utf8.allSatisfy { (65...90).contains($0) || (97...122).contains($0) ||
            (48...57).contains($0) || $0 == 45 || $0 == 95 }
    }

    func callback(_ url: URL, path: String) throws -> [String: String] {
        let invalid = ClientError.invalid("The response didn’t match this server or session.")
        guard url.absoluteString.utf8.count <= 2048,
              let parts = URLComponents(url: url, resolvingAgainstBaseURL: false),
              parts.scheme == MobileSignIn.scheme, parts.host == nil, parts.user == nil, parts.password == nil,
              parts.port == nil, parts.percentEncodedPath == path, parts.fragment == nil,
              let items = parts.queryItems, items.count == 3 else { throw invalid }
        var fields = [String: String]()
        for item in items {
            guard let value = item.value, fields.updateValue(value, forKey: item.name) == nil else { throw invalid }
        }
        guard fields["state"] == state, fields["iss"] == origin.absoluteString else { throw invalid }
        return fields
    }
}

/// The browser receives a challenge. Only this native attempt holds the verifier.
struct MobileSignIn {
    static let scheme = "com.uchiyomi.reader"
    private let context: BrowserContext
    var origin: URL { context.origin }
    var state: String { context.state }
    let verifier = BrowserContext.randomToken()

    init(origin: URL) throws { context = try BrowserContext(origin: origin) }

    var browserURL: URL {
        var parts = URLComponents(url: context.origin, resolvingAgainstBaseURL: false)!
        parts.path = "/mobile-sign-in/"
        parts.queryItems = [
            URLQueryItem(name: "state", value: state),
            URLQueryItem(name: "code_challenge", value: BrowserContext.base64URL(Data(SHA256.hash(data: Data(verifier.utf8)))))
        ]
        return parts.url!
    }

    /// nil is an explicit cancellation from the expected server for this attempt.
    func code(from url: URL) throws -> String? {
        let fields = try context.callback(url, path: "/mobile-sign-in")
        if fields["error"] == "access_denied" { return nil }
        guard let code = fields["code"], BrowserContext.validToken(code) else {
            throw ClientError.invalid("Invalid sign-in code.")
        }
        return code
    }
}

/// A passkey change carries a short-lived request in the fragment. Its result can only
/// prompt the current reader to recheck its own account with the server.
struct MobilePasskeyChange {
    enum Action: String { case add, remove }
    enum Result: String { case added, removed, cancelled, failed }
    private let context: BrowserContext
    private let success: Result
    let browserURL: URL

    init(origin: URL, request: String, action: Action) throws {
        context = try BrowserContext(origin: origin)
        success = action == .add ? .added : .removed
        guard BrowserContext.validToken(request) else { throw ClientError.invalid("Invalid passkey request.") }
        var parts = URLComponents(url: origin, resolvingAgainstBaseURL: false)!
        parts.path = "/mobile-passkey/"
        parts.fragment = "state=\(context.state)&request=\(request)"
        browserURL = parts.url!
    }

    func result(from url: URL) throws -> Result {
        let fields = try context.callback(url, path: "/mobile-passkey")
        guard let value = fields["result"], let result = Result(rawValue: value),
              result == success || result == .cancelled || result == .failed else {
            throw ClientError.invalid("Invalid passkey result.")
        }
        return result
    }
}

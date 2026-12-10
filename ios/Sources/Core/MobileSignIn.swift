import CryptoKit
import Foundation

/// The browser receives a challenge. Only this native attempt holds the verifier.
struct MobileSignIn {
    static let scheme = "com.uchiyomi.reader"
    let origin: URL
    let state: String
    let verifier: String

    init(origin: URL) throws {
        guard origin.scheme == "https", try ServerProfile.parse(origin.absoluteString) == origin else {
            throw ClientError.invalid("Sign in needs a secure server address.")
        }
        self.origin = origin
        state = Self.randomToken()
        verifier = Self.randomToken()
    }

    private static func randomToken() -> String {
        SymmetricKey(size: .bits256).withUnsafeBytes { base64URL(Data($0)) }
    }

    private static func base64URL(_ data: Data) -> String {
        data.base64EncodedString().replacingOccurrences(of: "+", with: "-")
            .replacingOccurrences(of: "/", with: "_").replacingOccurrences(of: "=", with: "")
    }

    var browserURL: URL {
        var parts = URLComponents(url: origin, resolvingAgainstBaseURL: false)!
        parts.path = "/mobile-sign-in/"
        parts.queryItems = [
            URLQueryItem(name: "state", value: state),
            URLQueryItem(name: "code_challenge", value: Self.base64URL(Data(SHA256.hash(data: Data(verifier.utf8)))))
        ]
        return parts.url!
    }

    /// nil is an explicit cancellation from the expected server for this attempt.
    func code(from url: URL) throws -> String? {
        let invalid = ClientError.invalid("The sign-in response didn’t match this server or session.")
        guard url.absoluteString.utf8.count <= 2048,
              let parts = URLComponents(url: url, resolvingAgainstBaseURL: false),
              parts.scheme == Self.scheme, parts.host == nil, parts.user == nil, parts.password == nil,
              parts.port == nil, parts.percentEncodedPath == "/mobile-sign-in", parts.fragment == nil,
              let items = parts.queryItems, items.count == 3 else { throw invalid }
        var fields = [String: String]()
        for item in items {
            guard let value = item.value, fields.updateValue(value, forKey: item.name) == nil else { throw invalid }
        }
        guard fields["state"] == state, fields["iss"] == origin.absoluteString else { throw invalid }
        if fields["error"] == "access_denied" { return nil }
        guard let code = fields["code"], code.utf8.count == 43,
              code.utf8.allSatisfy({ (65...90).contains($0) || (97...122).contains($0) ||
                  (48...57).contains($0) || $0 == 45 || $0 == 95 }) else { throw invalid }
        return code
    }
}

import CryptoKit
import Foundation
import Testing
@testable import UchiyomiCore

private final class MobileVault: CookieVault {
    var data: Data?
    func read() -> Data? { data }
    func write(_ data: Data) { self.data = data }
}

struct MobileSignInTests {
    let server = URL(string: "https://reader.example:8443")!
    let code = String(repeating: "X", count: 43)

    // Reintroduce by treating a missing mobileSignIn key as available in ServerSignInAvailability.from.
    @Test func capabilityDistinguishesAnOldServerFromAnUnusableResponse() {
        func availability(_ json: String, status: Int = 200) -> ServerSignInAvailability {
            .from(HTTPResponse(status: status, headers: ["Content-Type": "application/json"], body: Data(json.utf8)))
        }
        #expect(availability(#"{"mode":"local","mobileSignIn":true}"#) == .available)
        #expect(availability(#"{"mode":"local"}"#) == .updateRequired)
        #expect(availability(#"{"mode":"local","mobileSignIn":false}"#) == .updateRequired)
        for malformed in ["", "{}", "<html>", #"{"mode":"local","mobileSignIn":"true"}"#, #"{"mode":"local","mobileSignIn":null}"#] {
            #expect(availability(malformed) == .unavailable)
        }
        #expect(availability(#"{"mode":"local"}"#, status: 503) == .unavailable)
    }

    // Reintroduce by putting the verifier, not its S256 hash, into MobileSignIn.browserURL.
    @Test func challengeIsBoundToTheSelectedOriginAndNeverContainsTheVerifier() throws {
        let first = try MobileSignIn(origin: server)
        let second = try MobileSignIn(origin: server)
        let parts = try #require(URLComponents(url: first.browserURL, resolvingAgainstBaseURL: false))
        #expect(parts.host == "reader.example" && parts.port == 8443 && parts.path == "/mobile-sign-in/")
        let expected = Data(SHA256.hash(data: Data(first.verifier.utf8))).base64EncodedString()
            .replacingOccurrences(of: "+", with: "-").replacingOccurrences(of: "/", with: "_").replacingOccurrences(of: "=", with: "")
        #expect(parts.queryItems == [.init(name: "state", value: first.state), .init(name: "code_challenge", value: expected)])
        #expect(first.state.count == 43 && first.verifier.count == 43)
        #expect(first.state != second.state && first.verifier != second.verifier && first.state != first.verifier)
        #expect(throws: (any Error).self) { try MobileSignIn(origin: URL(string: "http://reader.example")!) }
    }

    // ⚠️ Reintroduce by dropping the state or iss comparison in MobileSignIn.code(from:): a callback from another
    // attempt or another server would be redeemed against this one.
    @Test func callbackValidatesEndpointStateIssuerAndUniqueParameters() throws {
        let attempt = try MobileSignIn(origin: server)
        let endpoint = "com.uchiyomi.reader:/mobile-sign-in"
        let context = "state=\(attempt.state)&iss=\(server.absoluteString)"
        #expect(try attempt.code(from: URL(string: "\(endpoint)?code=\(code)&\(context)")!) == code)
        #expect(try attempt.code(from: URL(string: "\(endpoint)?error=access_denied&\(context)")!) == nil)
        for invalid in ["other:/mobile-sign-in?code=\(code)&\(context)", "com.uchiyomi.reader://host/mobile-sign-in?code=\(code)&\(context)",
                        "\(endpoint)/?code=\(code)&\(context)", "\(endpoint)?code=\(code)&\(context)#fragment",
                        "\(endpoint)?code=\(code)&state=previous&iss=\(server)", "\(endpoint)?code=\(code)&state=\(attempt.state)&iss=https://reader.example",
                        "\(endpoint)?code=short&\(context)", "\(endpoint)?code=\(code)&\(context)&code=\(code)",
                        "\(endpoint)?error=access_denied&state=wrong&iss=\(server)", "\(endpoint)?error=unexpected&\(context)"] {
            #expect(throws: (any Error).self) { try attempt.code(from: URL(string: invalid)!) }
        }
    }

    // Reintroduce by dropping the domain, path, HttpOnly or expiry filter in RemoteClient.mobileSession, or the owner
    // check in commitMobileSession: a stray or another profile's cookie is then saved as this server's session.
    @Test func cookiesCommitOnlyForTheirActiveProfileAfterASuccessfulExchange() throws {
        let vault = MobileVault(), otherVault = MobileVault()
        let client = try RemoteClient(origin: server, vault: vault)
        let other = try RemoteClient(origin: server, vault: otherVault)
        defer { client.cancel(); other.cancel() }
        let endpoint = try client.url(for: "/auth/mobile/exchange")
        func response(_ status: Int, url: URL? = nil) -> HTTPURLResponse {
            HTTPURLResponse(url: url ?? endpoint, statusCode: status, httpVersion: nil, headerFields: nil)!
        }
        func cookie(_ name: String, host: String = "reader.example", path: String = "/", httpOnly: Bool = true, expired: Bool = false) -> HTTPCookie {
            var properties: [HTTPCookiePropertyKey: Any] = [.name: name, .value: "sample", .domain: host, .path: path, .secure: "TRUE"]
            if httpOnly { properties[HTTPCookiePropertyKey("HttpOnly")] = "TRUE" }
            if expired { properties[.expires] = Date.distantPast }
            return HTTPCookie(properties: properties)!
        }
        let refresh = cookie("yomi_rt")
        let untrusted = [cookie("unrelated"), cookie("yomi_rt", host: ".example"), cookie("yomi_rt", path: "/api"),
                         cookie("yomi_rt", httpOnly: false), cookie("yomi_rt", expired: true)]
        #expect(throws: (any Error).self) { try client.mobileSession(from: response(401), received: [refresh]) }
        #expect(throws: (any Error).self) { try client.mobileSession(from: response(204, url: server), received: [refresh]) }
        #expect(throws: (any Error).self) { try client.mobileSession(from: response(204), received: untrusted) }
        #expect(throws: (any Error).self) { try client.mobileSession(from: response(204), received: [refresh]) }
        let session = try client.mobileSession(from: response(204), received: untrusted + [refresh, cookie("yomi_img"), cookie("yomi_dev", path: "/auth")])
        #expect(vault.data == nil)
        #expect(throws: (any Error).self) { try other.commitMobileSession(session) }
        #expect(otherVault.data == nil)
        try client.commitMobileSession(session)
        let saved = try #require(vault.data)
        let records = try #require(PropertyListSerialization.propertyList(from: saved, format: nil) as? [[String: Any]])
        #expect(Set(records.compactMap { $0["Name"] as? String }) == Set(["yomi_rt", "yomi_img"]))
        #expect(records.count == 2)
        client.cancel()
        #expect(throws: (any Error).self) { try client.commitMobileSession(session) }
        #expect(vault.data == saved)
    }
}

import Foundation
import Testing
@testable import UchiyomiCore

private final class FixtureGrants: OfflineTransferGrants {
    private var values: [String: String] = [:]
    var unavailable = false
    private(set) var deletionAttempts: [UUID: Int] = [:]
    func put(_ grant: String, for job: OfflineTransferStore.Job) throws { values[job.taskKey] = grant }
    func grant(for job: OfflineTransferStore.Job) -> String? { values[job.taskKey] }
    func remove(_ job: OfflineTransferStore.Job) throws {
        deletionAttempts[job.attempt, default: 0] += 1
        if unavailable { throw CocoaError(.fileWriteNoPermission) }
        values.removeValue(forKey: job.taskKey)
    }
    func removeProfile(_ id: UUID) throws { values = values.filter { !$0.key.hasPrefix(id.uuidString + "/") } }
}

/// Hold a resumed request in the running state without opening a network connection.
private final class PendingTransferProtocol: URLProtocol {
    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
    override func startLoading() {}
    override func stopLoading() {}
}

/// A complete chapter package served through Foundation's normal download/delegate path.
private final class ChapterTransferProtocol: URLProtocol {
    static let package: Data = {
        let manifest = Data(#"{"ownerId":"reader","bookId":"chapter"}"#.utf8)
        var length = UInt32(manifest.count).bigEndian
        return Data("UYO1".utf8) + withUnsafeBytes(of: &length) { Data($0) } + manifest + Data([1, 2, 3])
    }()
    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
    override func startLoading() {
        let data = Self.package
        let response = HTTPURLResponse(url: request.url!, statusCode: 200, httpVersion: "HTTP/1.1",
                                       headerFields: ["Content-Type": "application/octet-stream", "Content-Length": String(data.count)])!
        client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
        if request.url?.lastPathComponent == "partial" {
            client?.urlProtocol(self, didLoad: data.prefix(8))
            return // Keep this task running while another transfer wakes the app.
        }
        client?.urlProtocol(self, didLoad: data)
        client?.urlProtocolDidFinishLoading(self)
    }
    override func stopLoading() {}
}

struct OfflineTransferTests {
    private let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    private let profile = ServerProfile(id: UUID(), origin: URL(string: "https://books.example:8443")!, port: 49161)
    private func job() -> OfflineTransferStore.Job {
        .init(profile: profile.id, id: UUID(), attempt: UUID(), origin: profile.origin, ownerId: "reader", bookId: "chapter")
    }
    private func package(owner: String = "reader", book: String = "chapter") throws -> Data {
        let manifest = try JSONSerialization.data(withJSONObject: ["ownerId": owner, "bookId": book])
        var count = UInt32(manifest.count).bigEndian
        return Data("UYO1".utf8) + withUnsafeBytes(of: &count) { Data($0) } + manifest
            + Data(repeating: 42, count: OfflineTransferStore.chunkSize)
    }
    private func response(_ url: URL, count: Int) -> HTTPURLResponse {
        HTTPURLResponse(url: url, statusCode: 200, httpVersion: "HTTP/1.1",
                        headerFields: ["Content-Type": "application/octet-stream", "Content-Length": String(count)])!
    }
    private func local(_ id: UUID, _ suffix: String = "", owner: String? = "reader", method: String = "GET", body: Data = Data()) -> HTTPRequest {
        let headers = owner.map { ["x-uchiyomi-owner": $0] } ?? [:]
        return HTTPRequest(method: method, target: BackgroundTransfers.route + id.uuidString + suffix, headers: headers, body: body)
    }

    private func batch(_ handles: [UUID], owner: String? = "reader") throws -> HTTPRequest {
        let headers = owner.map { ["x-uchiyomi-owner": $0] } ?? [:]
        return HTTPRequest(method: "POST", target: BackgroundTransfers.route + "status", headers: headers,
                           body: try JSONEncoder().encode(["handles": handles]))
    }

    @Test func batchStatusPreservesOrderScopeAndMissingEntries() async throws {
        defer { try? FileManager.default.removeItem(at: root) }
        let configuration = URLSessionConfiguration.ephemeral
        configuration.protocolClasses = [PendingTransferProtocol.self]
        let grants = FixtureGrants(), store = OfflineTransferStore(root: root)
        let service = BackgroundTransfers(root: root, configuration: configuration, grants: grants)
        let pending = UUID(), interrupted = job()
        var ready = job()
        ready.state = .ready
        ready.bytes = 452
        let foreign = OfflineTransferStore.Job(profile: profile.id, id: UUID(), attempt: UUID(), origin: profile.origin,
                                                ownerId: "other", bookId: "chapter")
        for item in [ready, interrupted, foreign] {
            try store.save(item)
            try grants.put("ticket", for: item)
        }
        let body = try JSONSerialization.data(withJSONObject: ["ownerId": "reader", "bookId": "chapter", "grant": String(repeating: "a", count: 64)])
        #expect(await service.respond(local(pending, method: "POST", body: body), profile: profile).status == 200)
        let request = try batch([pending, ready.id, UUID(), interrupted.id, foreign.id, ready.id])
        let result = await service.respond(request, profile: profile)
        #expect(result.status == 200)
        let items = try #require(JSONSerialization.jsonObject(with: result.body) as? [Any])
        try #require(items.count == 6)
        let first = try #require(items[0] as? [String: Any])
        #expect(first["state"] as? String == "transferring")
        #expect(first["received"] as? Int == 0)
        #expect(first["total"] is NSNull)
        for index in [1, 5] {
            let entry = try #require(items[index] as? [String: Any])
            #expect(entry["state"] as? String == "ready")
            #expect(entry["total"] as? Int == 452)
        }
        #expect(items[2] is NSNull && items[4] is NSNull)
        #expect((items[3] as? [String: Any])?["state"] as? String == "failed")
        #expect(grants.grant(for: ready) == nil && grants.grant(for: interrupted) == nil)
        #expect(grants.grant(for: foreign) == "ticket")
        #expect(try store.read(profile.id, foreign.id)?.active == true)
        let other = ServerProfile(id: UUID(), origin: profile.origin, port: 49162)
        let changed = ServerProfile(id: profile.id, origin: URL(string: "https://other.example")!, port: profile.port)
        for server in [other, changed] {
            let denied = await service.respond(request, profile: server)
            let hidden = try #require(JSONSerialization.jsonObject(with: denied.body) as? [NSNull])
            #expect(hidden.count == items.count)
        }
        #expect(await service.respond(local(pending, method: "DELETE"), profile: profile).status == 204)
    }

    @Test func terminalStatusSurvivesKeychainFailureAndRetriesOnlyUnclearedGrants() async throws {
        defer { try? FileManager.default.removeItem(at: root) }
        let store = OfflineTransferStore(root: root), grants = FixtureGrants()
        let service = BackgroundTransfers(root: root, configuration: .ephemeral, grants: grants)
        let ready = job(), interrupted = job()
        for item in [ready, interrupted] {
            try store.save(item)
            try grants.put("ticket", for: item)
        }
        let bytes = try package(), temporary = root.appendingPathComponent("temporary")
        try bytes.write(to: temporary)
        try store.finish(ready, response: response(ready.endpoint, count: bytes.count), temporary: temporary)
        let request = try batch([ready.id, interrupted.id])
        grants.unavailable = true
        let response = await service.respond(request, profile: profile)
        #expect(response.status == 200)
        let entries = try #require(JSONSerialization.jsonObject(with: response.body) as? [[String: Any]])
        #expect(entries.compactMap { $0["state"] as? String } == ["ready", "failed"])
        #expect(await service.respond(local(ready.id, "/data?offset=0"), profile: profile).status == 200)
        #expect(grants.grant(for: ready) == "ticket")
        #expect(grants.grant(for: interrupted) == "ticket")

        grants.unavailable = false
        for _ in 0..<3 {
            #expect(await service.respond(request, profile: profile).status == 200)
        }
        for item in [ready, interrupted] {
            #expect(grants.grant(for: item) == nil)
            #expect(await service.respond(local(item.id, method: "DELETE"), profile: profile).status == 204)
            #expect(grants.deletionAttempts[item.attempt] == 2)
        }
    }

    @Test func unreadableRecordIsNotReportedAsMissingOrReady() async throws {
        defer { try? FileManager.default.removeItem(at: root) }
        let store = OfflineTransferStore(root: root), grants = FixtureGrants()
        let service = BackgroundTransfers(root: root, configuration: .ephemeral, grants: grants)
        let damaged = job()
        try store.save(damaged)
        try grants.put("ticket", for: damaged)
        let record = root.appendingPathComponent(profile.id.uuidString).appendingPathComponent(damaged.id.uuidString + ".json")
        try Data("{".utf8).write(to: record)
        let request = try batch([UUID(), damaged.id])
        #expect(await service.respond(request, profile: profile).status == 503)
        #expect(await service.respond(local(damaged.id), profile: profile).status == 503)
        #expect(grants.grant(for: damaged) == "ticket")
    }

    @Test func batchStatusRejectsUnscopedMalformedAndOversizedRequests() async throws {
        let service = BackgroundTransfers(root: root, configuration: .ephemeral, grants: FixtureGrants())
        let handles = (0..<128).map { _ in UUID() }
        let allowed = try batch(handles), unsigned = try batch(handles, owner: nil), oversized = try batch(handles + [UUID()])
        #expect(await service.respond(allowed, profile: profile).status == 200)
        #expect(await service.respond(unsigned, profile: profile).status == 403)
        #expect(await service.respond(oversized, profile: profile).status == 400)
        let invalid = HTTPRequest(method: "POST", target: allowed.target, headers: allowed.headers,
                                  body: Data(#"{"handles":["not-a-uuid"]}"#.utf8))
        #expect(await service.respond(invalid, profile: profile).status == 400)
        let get = HTTPRequest(method: "GET", target: allowed.target, headers: allowed.headers, body: allowed.body)
        #expect(await service.respond(get, profile: profile).status == 405)
    }

    @Test func statusRechecksReleasedReplacedAndCompletedJobsAfterSnapshot() throws {
        defer { try? FileManager.default.removeItem(at: root) }
        let store = OfflineTransferStore(root: root), grants = FixtureGrants()
        let service = BackgroundTransfers(root: root, configuration: .ephemeral, grants: grants)
        var released = job(), completed = job()
        released.state = .ready
        let replaced = job(), original = [released, replaced, completed]
        for item in original { try store.save(item) }
        // Simulate work on the serial delegate queue between requesting and receiving the task list.
        try store.remove(released)
        let replacement = OfflineTransferStore.Job(profile: profile.id, id: replaced.id, attempt: UUID(),
                                                     origin: profile.origin, ownerId: "reader", bookId: replaced.bookId)
        try store.save(replacement)
        try grants.put("new", for: replacement)
        completed.state = .ready
        completed.bytes = 96
        try store.save(completed)
        let result = try service.statusResponse(original, batch: true, tasks: [])
        let items = try #require(JSONSerialization.jsonObject(with: result.body) as? [Any])
        try #require(items.count == 3)
        #expect(items[0] is NSNull && items[1] is NSNull)
        #expect((items[2] as? [String: Any])?["state"] as? String == "ready")
        #expect(try store.read(profile.id, replacement.id)?.active == true)
        #expect(grants.grant(for: replacement) == "new")
    }

    @Test func stageReadAndRemoveOnTheOriginalProfileOnly() async throws {
        defer { try? FileManager.default.removeItem(at: root) }
        let store = OfflineTransferStore(root: root), job = job()
        try store.save(job)
        let bytes = try package()
        let temporary = root.appendingPathComponent("temporary")
        try bytes.write(to: temporary)
        try store.finish(job, response: response(job.endpoint, count: bytes.count), temporary: temporary)
        let service = BackgroundTransfers(root: root, configuration: .ephemeral, grants: FixtureGrants())
        let other = ServerProfile(id: UUID(), origin: profile.origin, port: 49162)
        #expect(await service.respond(local(job.id, owner: nil), profile: profile).status == 403)
        #expect(await service.respond(local(job.id, owner: "other"), profile: profile).status == 404)
        #expect(await service.respond(local(job.id), profile: other).status == 404)
        let status = await service.respond(local(job.id), profile: profile)
        let json = try #require(JSONSerialization.jsonObject(with: status.body) as? [String: Any])
        #expect(json["state"] as? String == "ready"); #expect(json["total"] as? Int == bytes.count)
        let chunk = OfflineTransferStore.chunkSize
        let first = await service.respond(local(job.id, "/data?offset=0"), profile: profile)
        let last = await service.respond(local(job.id, "/data?offset=\(chunk)"), profile: profile)
        #expect(first.body.count == chunk); #expect(first.body + last.body == bytes)
        let end = await service.respond(local(job.id, "/data?offset=\(bytes.count)"), profile: profile)
        #expect(end.status == 200 && end.body.isEmpty)
        #expect(await service.respond(local(job.id, "/data?offset=\(bytes.count+1)"), profile: profile).status == 416)
        #expect(await service.respond(local(job.id, "/data?offset=-1"), profile: profile).status == 400)
        #expect(await service.respond(local(job.id, method: "DELETE", body: Data()), profile: other).status == 204)
        #expect(await service.respond(local(job.id, method: "DELETE"), profile: profile).status == 204)
        #expect(await service.respond(local(job.id), profile: profile).status == 404)
    }

    @Test func wrongOriginOwnerBookAndIncompleteResponseCannotBecomeReady() throws {
        defer { try? FileManager.default.removeItem(at: root) }
        let store = OfflineTransferStore(root: root)
        for (bytes, url, delta) in [
            (try package(owner: "other"), profile.origin.appendingPathComponent("api/offline-transfer"), 0),
            (try package(book: "wrong"), profile.origin.appendingPathComponent("api/offline-transfer"), 0),
            (try package(), URL(string: "https://changed.example/api/offline-transfer")!, 0),
            (try package(), profile.origin.appendingPathComponent("api/offline-transfer"), 1),
        ] {
            let item = job()
            try store.save(item)
            let temporary = root.appendingPathComponent(UUID().uuidString)
            try bytes.write(to: temporary)
            try store.finish(item, response: response(url, count: bytes.count + delta), temporary: temporary)
            let failed = try #require(try store.read(item.profile, item.id))
            #expect(failed.state == .failed)
            #expect(try store.data(failed, offset: 0).status == 409)
        }
    }

    @Test func interruptedTransferStaysFailedUntilExplicitlyReleased() async throws {
        defer { try? FileManager.default.removeItem(at: root) }
        let store = OfflineTransferStore(root: root), grants = FixtureGrants(), item = job()
        let grant = String(repeating: "a", count: 64)
        try store.save(item)
        try grants.put(grant, for: item)
        let service = BackgroundTransfers(root: root, configuration: .ephemeral, grants: grants)
        let status = await service.respond(local(item.id), profile: profile)
        let json = try #require(JSONSerialization.jsonObject(with: status.body) as? [String: Any])
        #expect(json["state"] as? String == "failed"); #expect(json["total"] is NSNull)
        #expect(grants.grant(for: item) == nil)
        let body = try JSONSerialization.data(withJSONObject: ["ownerId": item.ownerId, "bookId": item.bookId, "grant": grant])
        let repeated = await service.respond(local(item.id, method: "POST", body: body), profile: profile)
        #expect(repeated.status == 200); #expect(try store.read(item.profile, item.id)?.attempt == item.attempt)
        let changed = try JSONSerialization.data(withJSONObject: ["ownerId": item.ownerId, "bookId": "different", "grant": grant])
        #expect(await service.respond(local(item.id, method: "POST", body: changed), profile: profile).status == 409)
        try await service.removeProfile(profile.id)
        #expect(try store.read(item.profile, item.id) == nil)
        #expect(await service.respond(local(item.id, method: "POST", body: body), profile: profile).status == 403)
    }

    @Test func relaunchResumesOnlyAnActiveMatchingSuspendedTask() throws {
        defer { try? FileManager.default.removeItem(at: root) }
        let store = OfflineTransferStore(root: root), item = job()
        try store.save(item)
        let service = BackgroundTransfers(root: root, configuration: .ephemeral, grants: FixtureGrants())
        let configuration = URLSessionConfiguration.ephemeral
        configuration.protocolClasses = [PendingTransferProtocol.self]
        let session = URLSession(configuration: configuration)
        defer { session.invalidateAndCancel() }
        let task = session.downloadTask(with: item.endpoint)
        task.taskDescription = item.taskKey
        #expect(task.state == .suspended)
        try service.restoreSuspendedTask(task)
        #expect(task.state == .running)

        let orphan = session.downloadTask(with: item.endpoint)
        try service.restoreSuspendedTask(orphan)
        #expect(orphan.state == .canceling || orphan.state == .completed)
    }

    @Test @MainActor func backgroundWakeReportsSiblingBytesBeforeCompletion() async throws {
        defer { try? FileManager.default.removeItem(at: root) }
        let store = OfflineTransferStore(root: root), pending = job()
        try store.save(pending)
        try store.save(job()) // A missing task may still be awaiting its completion callback.
        let service = BackgroundTransfers(root: root, configuration: .ephemeral, grants: FixtureGrants())
        // A separate session advances without delivering any byte callbacks to the service.
        let configuration = URLSessionConfiguration.ephemeral
        configuration.protocolClasses = [ChapterTransferProtocol.self]
        let session = URLSession(configuration: configuration)
        defer { session.invalidateAndCancel() }
        let task = session.downloadTask(with: pending.endpoint.appendingPathComponent("partial"))
        task.taskDescription = pending.taskKey
        task.resume()
        let deadline = ContinuousClock.now + .seconds(5)
        while task.countOfBytesReceived == 0 && ContinuousClock.now < deadline {
            try await Task.sleep(for: .milliseconds(10))
        }
        try #require(task.countOfBytesReceived == 8)

        var last: DownloadActivityProgress.Snapshot?
        var completed = false
        service.observeDownloads { @MainActor state, _ in last = state }
        service.restore {
            MainActor.assertIsolated()
            #expect(last?.receivedBytes == 8)
            #expect(last?.total == 2 && last?.failed == 0)
            completed = true
        }
        // Wait for restore to install its completion on the serial delegate queue.
        _ = await service.respond(try batch([]), profile: profile)
        service.urlSessionDidFinishEvents(forBackgroundURLSession: session)
        while !completed && ContinuousClock.now < deadline {
            try await Task.sleep(for: .milliseconds(10))
        }
        #expect(completed)
    }

    @Test func enqueueAndDownloadDelegateDriveTheActivityBeforeWebImport() async throws {
        defer { try? FileManager.default.removeItem(at: root) }
        let configuration = URLSessionConfiguration.ephemeral
        configuration.protocolClasses = [ChapterTransferProtocol.self]
        let service = BackgroundTransfers(root: root, configuration: configuration, grants: FixtureGrants())
        actor Events {
            var snapshots: [DownloadActivityProgress.Snapshot] = []
            func append(_ snapshot: DownloadActivityProgress.Snapshot?) {
                if let snapshot { snapshots.append(snapshot) }
            }
        }
        let events = Events()
        service.observeDownloads { state, _ in await events.append(state) }
        let id = UUID()
        let body = try JSONSerialization.data(withJSONObject: ["ownerId": "reader", "bookId": "chapter", "grant": String(repeating: "a", count: 64)])
        #expect(await service.respond(local(id, method: "POST", body: body), profile: profile).status == 200)
        let deadline = ContinuousClock.now + .seconds(5)
        while await events.snapshots.last?.finished != true && ContinuousClock.now < deadline {
            try await Task.sleep(for: .milliseconds(20))
        }
        let history = await events.snapshots
        let first = try #require(history.first), last = try #require(history.last)
        #expect(!first.finished && first.total == 1)
        #expect(first.id == last.id && last.finished && last.transferred == 1 && last.failed == 0)
        #expect(last.receivedBytes == ChapterTransferProtocol.package.count)
    }

    @Test func completedTransferSurvivesReopeningWithoutProgressTracking() async throws {
        defer { try? FileManager.default.removeItem(at: root) }
        let configuration = URLSessionConfiguration.ephemeral
        configuration.protocolClasses = [ChapterTransferProtocol.self]
        let service = BackgroundTransfers(root: root, configuration: configuration, grants: FixtureGrants())
        let id = UUID()
        let body = try JSONSerialization.data(withJSONObject: ["ownerId": "reader", "bookId": "chapter", "grant": String(repeating: "a", count: 64)])
        #expect(await service.respond(local(id, method: "POST", body: body), profile: profile).status == 200)
        let deadline = ContinuousClock.now + .seconds(5)
        while ContinuousClock.now < deadline {
            let response = await service.respond(local(id), profile: profile)
            let status = try #require(JSONSerialization.jsonObject(with: response.body) as? [String: Any])
            if status["state"] as? String == "ready" { break }
            try await Task.sleep(for: .milliseconds(20))
        }
        let reopened = BackgroundTransfers(root: root, configuration: .ephemeral, grants: FixtureGrants())
        let data = await reopened.respond(local(id, "/data?offset=0"), profile: profile)
        #expect(data.status == 200)
        #expect(data.body == ChapterTransferProtocol.package)
    }

    @Test func firstRequestHasNoAccountCredentials() throws {
        let request = try #require(BackgroundTransfers.transferRequest(profile: profile))
        #expect(request.url?.absoluteString == "https://books.example:8443/api/offline-transfer")
        #expect(request.httpShouldHandleCookies == false)
        #expect(request.value(forHTTPHeaderField: "Authorization") == nil)
        let endpoint = try #require(request.url)
        func space(_ host: String = "books.example", _ port: Int = 8443, _ scheme: String = "https",
                   _ realm: String = BackgroundTransfers.realm, _ method: String = NSURLAuthenticationMethodHTTPBasic) -> URLProtectionSpace {
            URLProtectionSpace(host: host, port: port, protocol: scheme, realm: realm, authenticationMethod: method)
        }
        #expect(BackgroundTransfers.matches(space(), endpoint: endpoint))
        for foreign in [space("another.example"), space("books.example", 443), space("books.example", 8443, "http"),
                        space("books.example", 8443, "https", "another realm"),
                        space("books.example", 8443, "https", BackgroundTransfers.realm, NSURLAuthenticationMethodHTTPDigest)] {
            #expect(!BackgroundTransfers.matches(foreign, endpoint: endpoint))
        }
        let insecure = ServerProfile(id: UUID(), origin: URL(string: "http://localhost:9000")!, port: 49161)
        #expect(BackgroundTransfers.transferRequest(profile: insecure) == nil)
    }
}

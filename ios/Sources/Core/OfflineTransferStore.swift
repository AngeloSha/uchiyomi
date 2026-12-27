import Foundation

/// All access runs on the background session's serial delegate queue, including removal and file reads.
struct OfflineTransferStore {
    static let maxBytes: Int64 = 2 * 1024 * 1024 * 1024
    static let chunkSize = 1024 * 1024

    enum State: String, Codable { case queued, transferring, ready, failed }
    struct Progress {
        let state: State
        let received: Int64
        let total: Int64?
        private var json: [String: Any] {
            ["state": state.rawValue, "received": received, "total": total as Any? ?? NSNull()]
        }
        func response() throws -> HTTPResponse { try Self.encode(json) }
        static func batchResponse(_ entries: [Progress?]) throws -> HTTPResponse {
            try encode(entries.map { $0?.json as Any? ?? NSNull() })
        }
        private static func encode(_ item: Any) throws -> HTTPResponse {
            HTTPResponse(status: 200, headers: ["Content-Type": "application/json"],
                         body: try JSONSerialization.data(withJSONObject: item))
        }
    }

    struct Job: Codable {
        let profile: UUID
        let id: UUID
        let attempt: UUID
        let origin: URL
        let ownerId: String
        let bookId: String
        var state: State = .queued
        var bytes: Int64 = 0

        // Task identifiers may be reused across sessions. A new attempt cannot adopt a late callback.
        var taskKey: String { "\(profile.uuidString)/\(id.uuidString)/\(attempt.uuidString)" }
        var endpoint: URL { origin.appendingPathComponent("api/offline-transfer") }
        var active: Bool { state == .queued || state == .transferring }
    }

    let root: URL
    private let fm = FileManager.default
    private func directory(_ profile: UUID) -> URL { root.appendingPathComponent(profile.uuidString, isDirectory: true) }
    private func file(_ profile: UUID, _ id: UUID, ext: String) -> URL {
        directory(profile).appendingPathComponent(id.uuidString).appendingPathExtension(ext)
    }
    private func package(_ job: Job) -> URL { file(job.profile, job.attempt, ext: "package") }

    func read(_ profile: UUID, _ id: UUID) throws -> Job? {
        let url = file(profile, id, ext: "json")
        do {
            let job = try JSONDecoder().decode(Job.self, from: Data(contentsOf: url))
            guard job.profile == profile, job.id == id else { throw CocoaError(.fileReadCorruptFile) }
            return job
        } catch let error as CocoaError where error.code == .fileReadNoSuchFile { return nil }
    }

    func job(forTask key: String?) throws -> Job? {
        guard let parts = key?.split(separator: "/"), parts.count == 3, let profile = UUID(uuidString: String(parts[0])),
              let id = UUID(uuidString: String(parts[1])), let job = try read(profile, id), job.taskKey == key else { return nil }
        return job
    }

    func save(_ job: Job) throws {
        let folder = directory(job.profile)
        try fm.createDirectory(at: folder, withIntermediateDirectories: true)
        var noBackup = URLResourceValues()
        noBackup.isExcludedFromBackup = true
        var transferRoot = root
        try transferRoot.setResourceValues(noBackup)
        try JSONEncoder().encode(job).write(to: file(job.profile, job.id, ext: "json"),
                                           options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])
    }

    func finish(_ job: Job, response: URLResponse?, temporary: URL) throws {
        guard job.active else { return }
        guard let http = response as? HTTPURLResponse, http.statusCode == 200,
              http.url == job.endpoint, http.mimeType?.lowercased() == "application/octet-stream" else {
            try fail(job); return
        }
        let count = try fileSize(temporary)
        guard count > 0, count <= Self.maxBytes,
              (http.expectedContentLength < 0 || count == http.expectedContentLength),
              try matchesManifest(temporary, job: job) else {
            try fail(job); return
        }
        let path = package(job)
        if fm.fileExists(atPath: path.path) { try fm.removeItem(at: path) }
        try fm.moveItem(at: temporary, to: path)
        #if os(iOS)
        try fm.setAttributes([.protectionKey: FileProtectionType.completeUntilFirstUserAuthentication], ofItemAtPath: path.path)
        #endif
        var ready = job
        ready.state = .ready
        ready.bytes = count
        try save(ready)
    }

    // Check ownership before exposing even the first byte. Full frame and page validation belongs
    // to the web importer, which can publish the chapter only in its original account transaction.
    private func matchesManifest(_ url: URL, job: Job) throws -> Bool {
        struct Identity: Decodable { let ownerId: String; let bookId: String }
        let file = try FileHandle(forReadingFrom: url)
        defer { try? file.close() }
        guard let prefix = try file.read(upToCount: 8), prefix.count == 8,
              prefix.prefix(4) == Data("UYO1".utf8) else { return false }
        let length = prefix.suffix(4).reduce(0) { $0 * 256 + Int($1) }
        guard (1...4 * 1024 * 1024).contains(length), let bytes = try file.read(upToCount: length),
              bytes.count == length, let identity = try? JSONDecoder().decode(Identity.self, from: bytes) else { return false }
        return identity.ownerId == job.ownerId && identity.bookId == job.bookId
    }

    /// The file is moved atomically only after the response and package owner have been validated.
    /// If killed between that move and metadata commit, a later launch can adopt this attempt's file.
    func recover(_ job: Job) throws -> Job {
        if fm.fileExists(atPath: package(job).path) {
            var ready = job
            ready.bytes = try fileSize(package(job))
            ready.state = .ready
            try save(ready)
            return ready
        }
        try fail(job)
        var failed = job
        failed.state = .failed
        failed.bytes = 0
        return failed
    }

    func jobs() throws -> [Job] {
        guard fm.fileExists(atPath: root.path) else { return [] }
        var records: [Job] = []
        for directory in try fm.contentsOfDirectory(at: root, includingPropertiesForKeys: nil) {
            guard let profile = UUID(uuidString: directory.lastPathComponent) else { continue }
            for file in try fm.contentsOfDirectory(at: directory, includingPropertiesForKeys: nil) where file.pathExtension == "json" {
                if let id = UUID(uuidString: file.deletingPathExtension().lastPathComponent), let job = try? read(profile, id) {
                    records.append(job)
                }
            }
        }
        return records
    }

    func fail(_ job: Job) throws {
        var failed = job
        failed.state = .failed
        failed.bytes = 0
        try save(failed)
        let path = package(job)
        if fm.fileExists(atPath: path.path) { try fm.removeItem(at: path) }
    }

    func data(_ job: Job, offset: Int64) throws -> HTTPResponse {
        guard job.state == .ready else { return .message(409, "transfer_not_ready") }
        guard (0...job.bytes).contains(offset) else { return .message(416, "invalid_offset") }
        let url = package(job)
        guard try fileSize(url) == job.bytes else { throw CocoaError(.fileReadCorruptFile) }
        let handle = try FileHandle(forReadingFrom: url)
        defer { try? handle.close() }
        try handle.seek(toOffset: UInt64(offset))
        let count = Int(min(Int64(Self.chunkSize), job.bytes - offset))
        let bytes = count == 0 ? Data() : try handle.read(upToCount: count) ?? Data()
        guard bytes.count == count else { throw CocoaError(.fileReadCorruptFile) }
        return HTTPResponse(status: 200, headers: ["Content-Type": "application/octet-stream"], body: bytes)
    }

    private func fileSize(_ url: URL) throws -> Int64 {
        let attributes = try fm.attributesOfItem(atPath: url.path)
        guard let size = attributes[.size] as? NSNumber else { throw CocoaError(.fileReadCorruptFile) }
        return size.int64Value
    }

    func remove(_ job: Job) throws {
        let path = package(job)
        if fm.fileExists(atPath: path.path) { try fm.removeItem(at: path) }
        try fm.removeItem(at: file(job.profile, job.id, ext: "json"))
    }

    func removeProfile(_ profile: UUID) throws {
        let path = directory(profile)
        if fm.fileExists(atPath: path.path) { try fm.removeItem(at: path) }
    }
}

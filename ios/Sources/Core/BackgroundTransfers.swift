import Foundation

/// A single, stable session for the entire installation. The system owns the transfer while the
/// reader is suspended. Only the server-issued chapter grant goes to its fixed HTTPS endpoint.
final class BackgroundTransfers: NSObject, URLSessionDownloadDelegate, @unchecked Sendable {
    typealias Job = OfflineTransferStore.Job
    private typealias Progress = OfflineTransferStore.Progress
    static let route = "/__uchiyomi/offline-transfer/"
    static let identifier = (Bundle.main.bundleIdentifier ?? "org.uchiyomi.reader") + ".offline-transfers.v1"
    static let shared = BackgroundTransfers(root: FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0]
        .appendingPathComponent("Uchiyomi/OfflineTransfers", isDirectory: true))

    static let realm = "Uchiyomi Offline Transfer"
    private let grants: any OfflineTransferGrants
    private let store: OfflineTransferStore
    private let queue = DispatchQueue(label: "org.uchiyomi.offline-transfers")
    private let delegates = OperationQueue()
    private let configuration: URLSessionConfiguration
    private var removed = Set<UUID>()
    private var clearedGrants = Set<String>()
    private var reconciled = false
    private var activity: DownloadActivityReporter?
    private var backgroundCompletion: (() -> Void)?
    private lazy var session = URLSession(configuration: configuration, delegate: self, delegateQueue: delegates)

    init(root: URL, configuration: URLSessionConfiguration = .background(withIdentifier: BackgroundTransfers.identifier),
         grants: any OfflineTransferGrants = KeychainTransferGrants()) {
        self.grants = grants
        store = OfflineTransferStore(root: root)
        configuration.httpCookieStorage = nil
        configuration.httpShouldSetCookies = false
        configuration.urlCredentialStorage = nil
        configuration.urlCache = nil
        configuration.requestCachePolicy = .reloadIgnoringLocalCacheData
        configuration.isDiscretionary = false
        #if os(iOS)
        configuration.sessionSendsLaunchEvents = true
        #endif
        self.configuration = configuration
        super.init()
        delegates.maxConcurrentOperationCount = 1
        delegates.underlyingQueue = queue
    }

    func observeDownloads(_ sink: @escaping DownloadActivityReporter.Sink) {
        queue.async {
            guard self.activity == nil, let jobs = try? self.store.jobs() else { return }
            self.activity = DownloadActivityReporter(root: self.store.root, jobs: jobs, queue: self.queue, sink: sink)
        }
    }

    /// The app delegate installs the completion handler before reconnecting to the background daemon.
    func restore(completion: @escaping () -> Void) {
        queue.async {
            self.backgroundCompletion = completion
            _ = self.session
        }
    }

    func reconnect() {
        queue.async {
            guard !self.reconciled, let jobs = try? self.store.jobs() else { return }
            self.reconciled = true
            guard !jobs.isEmpty else { return }
            self.session.getAllTasks { tasks in
                let keys = Set(tasks.compactMap(\.taskDescription))
                self.queue.async {
                    for task in tasks {
                        if task.state == .suspended { try? self.restoreSuspendedTask(task) }
                        self.reportProgress(of: task)
                    }
                    for prior in jobs {
                        guard let job = try? self.store.job(forTask: prior.taskKey) else { continue }
                        if !job.active { try? self.clearGrant(job) }
                        else if !keys.contains(job.taskKey) { _ = try? self.recover(job) }
                    }
                }
            }
        }
    }

    // A background URLSession can advance while this process is suspended. Refresh its
    // counters on foreground entry without treating an undelivered completion as a lost task.
    func refreshProgress() {
        queue.async {
            guard self.activity?.hasPendingTransfers == true else { return }
            self.sampleProgress(in: self.session)
        }
    }

    private func sampleProgress(in session: URLSession, completion: (() -> Void)? = nil) {
        session.getAllTasks { tasks in
            self.queue.async {
                for task in tasks { self.reportProgress(of: task) }
                self.finishReporting(completion)
            }
        }
    }

    private func finishReporting(_ completion: (() -> Void)?) {
        activity?.flush()
        guard let completion else { return }
        let delivery = activity?.delivery
        Task { @MainActor in
            await delivery?.value
            completion()
        }
    }

    func flushProgress() {
        queue.async { self.activity?.flush() }
    }

    private func reportProgress(of task: URLSessionTask) {
        activity?.progress(taskKey: task.taskDescription, received: task.countOfBytesReceived,
                           expected: task.countOfBytesExpectedToReceive)
    }

    // Enqueue persists the job before creating its suspended task. A process exit before resume()
    // can leave that task in the daemon, or leave it without a job description to reconnect to.
    func restoreSuspendedTask(_ task: URLSessionTask) throws {
        guard let job = try store.job(forTask: task.taskDescription), job.active else {
            task.cancel()
            return
        }
        task.resume()
    }

    // A terminal job no longer needs a grant to read its file. Retry failed Keychain
    // cleanup on a later poll or release, without failing the whole status snapshot.
    // Remember only successful deletions, scoped to this attempt and process.
    private func clearGrant(_ job: Job) throws {
        guard !clearedGrants.contains(job.taskKey) else { return }
        try grants.remove(job)
        clearedGrants.insert(job.taskKey)
    }

    private func recover(_ job: Job) throws -> Job {
        let recovered = try store.recover(job)
        activity?.record(recovered)
        try? clearGrant(job)
        return recovered
    }

    func respond(_ request: HTTPRequest, profile: ServerProfile) async -> HTTPResponse {
        await withCheckedContinuation { continuation in
            queue.async {
                let finish: (HTTPResponse) -> Void = { continuation.resume(returning: $0) }
                do { try self.handle(request, profile: profile, finish: finish) }
                catch { finish(.message(503, "transfer_storage_unavailable")) }
            }
        }
    }

    private struct Enqueue: Decodable { let ownerId: String; let bookId: String; let grant: String }
    private struct StatusRequest: Decodable { let handles: [UUID] }
    private func identifier(_ value: String) -> Bool {
        !value.isEmpty && value.utf8.count <= 128 && value.utf8.allSatisfy { (33...126).contains($0) }
    }
    static func transferRequest(profile: ServerProfile) -> URLRequest? {
        guard profile.origin.scheme == "https",
              (try? ServerProfile.parse(profile.origin.absoluteString)) == profile.origin else { return nil }
        var result = URLRequest(url: profile.origin.appendingPathComponent("api/offline-transfer"))
        result.cachePolicy = .reloadIgnoringLocalCacheData
        result.httpShouldHandleCookies = false
        result.setValue("application/octet-stream", forHTTPHeaderField: "Accept")
        result.setValue("identity", forHTTPHeaderField: "Accept-Encoding")
        return result
    }

    private func handle(_ request: HTTPRequest, profile: ServerProfile, finish: @escaping (HTTPResponse) -> Void) throws {
        guard !removed.contains(profile.id), request.target.hasPrefix(Self.route),
              let owner = request.headers["x-uchiyomi-owner"], identifier(owner) else {
            finish(.message(403, "transfer_access_denied")); return
        }
        if request.target == Self.route + "status" {
            guard request.method == "POST" else { finish(.message(405, "method_not_allowed")); return }
            guard request.bodyFile == nil, request.body.count <= 16_384,
                  let body = try? JSONDecoder().decode(StatusRequest.self, from: request.body),
                  body.handles.count <= 128 else {
                finish(.message(400, "invalid_handles")); return
            }
            let jobs = try body.handles.map { id -> Job? in
                guard let job = try store.read(profile.id, id), job.origin == profile.origin,
                      job.ownerId == owner else { return nil }
                return job
            }
            try status(jobs, batch: true, finish: finish)
            return
        }
        let target = request.target.dropFirst(Self.route.count).split(separator: "/", maxSplits: 1, omittingEmptySubsequences: false)
        guard let raw = target.first, let id = UUID(uuidString: String(raw)) else { finish(.message(404, "unknown_transfer")); return }
        let job = try store.read(profile.id, id)
        if let job, job.origin != profile.origin || job.ownerId != owner { finish(.message(404, "unknown_transfer")); return }

        if target.count == 2 {
            let resource = target[1], prefix = "data?offset="
            guard request.method == "GET", resource.hasPrefix(prefix), let job else { finish(.message(404, "unknown_transfer")); return }
            let digits = resource.dropFirst(prefix.count)
            guard !digits.isEmpty, digits.utf8.allSatisfy({ (48...57).contains($0) }), let offset = Int64(digits) else {
                finish(.message(400, "invalid_offset")); return
            }
            do { finish(try store.data(job, offset: offset)) }
            catch { try store.fail(job); finish(.message(409, "transfer_unavailable")) }
            return
        }
        switch request.method {
        case "POST":
            guard request.bodyFile == nil, request.body.count <= 16_384,
                  let body = try? JSONDecoder().decode(Enqueue.self, from: request.body), body.ownerId == owner,
                  identifier(body.bookId), (40...8192).contains(body.grant.utf8.count),
                  body.grant.utf8.allSatisfy({ (65...90).contains($0) || (97...122).contains($0) || (48...57).contains($0) || $0 == 45 || $0 == 95 }),
                  let remote = Self.transferRequest(profile: profile) else {
                finish(.message(400, "invalid_transfer")); return
            }
            if let job {
                guard job.bookId == body.bookId else { finish(.message(409, "transfer_conflict")); return }
                try status([job], batch: false, finish: finish); return
            }
            let new = Job(profile: profile.id, id: id, attempt: UUID(), origin: profile.origin, ownerId: owner, bookId: body.bookId)
            // Persist first: a process death in the gap is a recoverable failed job, never an unowned download.
            try store.save(new)
            do { try grants.put(body.grant, for: new) }
            catch { try store.fail(new); throw error }
            let task = session.downloadTask(with: remote)
            task.taskDescription = new.taskKey
            activity?.enqueue(new)
            task.resume()
            finish(try Progress(state: .queued, received: 0, total: nil).response())
        case "GET":
            guard let job else { finish(.message(404, "unknown_transfer")); return }
            try status([job], batch: false, finish: finish)
        case "DELETE":
            if let job {
                try clearGrant(job)
                try store.remove(job)
                clearedGrants.remove(job.taskKey)
                activity?.remove(job)
                if job.active {
                    session.getAllTasks { tasks in tasks.filter { $0.taskDescription == job.taskKey }.forEach { $0.cancel() } }
                }
            }
            finish(HTTPResponse(status: 204))
        default: finish(.message(405, "method_not_allowed"))
        }
    }

    private func status(_ jobs: [Job?], batch: Bool, finish: @escaping (HTTPResponse) -> Void) throws {
        guard jobs.contains(where: { $0?.active == true }) else {
            finish(try statusResponse(jobs, batch: batch, tasks: nil)); return
        }
        session.getAllTasks { tasks in
            self.queue.async {
                do { finish(try self.statusResponse(jobs, batch: batch, tasks: tasks)) }
                catch { finish(.message(503, "transfer_storage_unavailable")) }
            }
        }
    }

    // Resolve all requested handles against one daemon snapshot. Recheck every attempt after
    // that asynchronous lookup, including terminal jobs that may already have been released.
    func statusResponse(_ jobs: [Job?], batch: Bool, tasks: [URLSessionTask]?) throws -> HTTPResponse {
        var byKey: [String: URLSessionTask] = [:]
        for task in tasks ?? [] {
            if let key = task.taskDescription { byKey[key] = task }
        }
        let results = try jobs.map { original -> Progress? in
            guard let original else { return nil }
            var job = original
            if tasks != nil {
                guard let current = try store.job(forTask: original.taskKey) else { return nil }
                job = current
            }
            if job.active, let task = byKey[job.taskKey] {
                reportProgress(of: task)
                let n = task.countOfBytesExpectedToReceive
                return Progress(state: task.state == .suspended ? .queued : .transferring,
                                received: max(0, task.countOfBytesReceived), total: n > 0 ? n : nil)
            }
            // A force-quit can leave a file or an interrupted job without a URLSession task.
            if job.active { job = try recover(job) }
            else { try? clearGrant(job) }
            return Progress(state: job.state, received: job.bytes, total: job.state == .ready ? job.bytes : nil)
        }
        if batch { return try Progress.batchResponse(results) }
        guard let result = results.first ?? nil else { return .message(404, "unknown_transfer") }
        return try result.response()
    }

    func removeProfile(_ id: UUID) async throws {
        try await withCheckedThrowingContinuation { (reply: CheckedContinuation<Void, Error>) in
            queue.async {
                do {
                    try self.grants.removeProfile(id)
                    try self.store.removeProfile(id)
                    self.clearedGrants = self.clearedGrants.filter { !$0.hasPrefix(id.uuidString + "/") }
                    self.activity?.removeProfile(id)
                    self.removed.insert(id)
                    self.session.getAllTasks { tasks in
                        tasks.filter { $0.taskDescription?.hasPrefix(id.uuidString + "/") == true }.forEach { $0.cancel() }
                        reply.resume()
                    }
                } catch { reply.resume(throwing: error) }
            }
        }
    }

    func urlSession(_ session: URLSession, downloadTask: URLSessionDownloadTask, didFinishDownloadingTo location: URL) {
        // URLSession deletes its temporary file on return. Move it before releasing this delegate callback.
        guard let job = try? store.job(forTask: downloadTask.taskDescription), job.active else { return }
        defer { try? clearGrant(job) }
        do { try store.finish(job, response: downloadTask.response, temporary: location) }
        catch { try? store.fail(job) }
        if let result = try? store.read(job.profile, job.id) { activity?.record(result) }
    }

    func urlSession(_ session: URLSession, downloadTask: URLSessionDownloadTask, didWriteData bytesWritten: Int64,
                    totalBytesWritten: Int64, totalBytesExpectedToWrite: Int64) {
        if totalBytesWritten > OfflineTransferStore.maxBytes || totalBytesExpectedToWrite > OfflineTransferStore.maxBytes {
            downloadTask.cancel()
        } else {
            activity?.progress(taskKey: downloadTask.taskDescription, received: totalBytesWritten,
                               expected: totalBytesExpectedToWrite)
        }
    }

    func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
        guard let job = try? store.job(forTask: task.taskDescription), job.active || error != nil else { return }
        try? store.fail(job)
        if let result = try? store.read(job.profile, job.id) { activity?.record(result) }
        try? clearGrant(job)
    }

    func urlSessionDidFinishEvents(forBackgroundURLSession session: URLSession) {
        let completion = backgroundCompletion
        backgroundCompletion = nil
        // A wake for one chapter can be our only chance to report the bytes received
        // by the other transfers while the reader was suspended.
        if activity?.hasPendingTransfers == true {
            sampleProgress(in: session, completion: completion)
        } else {
            finishReporting(completion)
        }
    }

    // Background URLSession follows redirects without asking its delegate. Never preemptively
    // attach a bearer header. Only disclose this task's grant to the selected HTTPS protection space.
    static func matches(_ space: URLProtectionSpace, endpoint: URL) -> Bool {
        !space.isProxy() && space.authenticationMethod == NSURLAuthenticationMethodHTTPBasic
            && space.protocol?.lowercased() == "https" && space.realm == realm
            && space.host.lowercased() == endpoint.host?.lowercased() && space.port == (endpoint.port ?? 443)
    }

    func urlSession(_ session: URLSession, task: URLSessionTask, didReceive challenge: URLAuthenticationChallenge,
                    completionHandler: @escaping (URLSession.AuthChallengeDisposition, URLCredential?) -> Void) {
        if challenge.protectionSpace.authenticationMethod == NSURLAuthenticationMethodServerTrust {
            completionHandler(.performDefaultHandling, nil); return
        }
        guard let job = try? store.job(forTask: task.taskDescription), job.active,
              challenge.previousFailureCount == 0, Self.matches(challenge.protectionSpace, endpoint: job.endpoint),
              task.originalRequest?.url == job.endpoint, task.currentRequest?.url == job.endpoint,
              (challenge.failureResponse == nil || challenge.failureResponse?.url == job.endpoint),
              let grant = grants.grant(for: job) else { completionHandler(.cancelAuthenticationChallenge, nil); return }
        completionHandler(.useCredential, URLCredential(user: "offline", password: grant, persistence: .none))
    }
}

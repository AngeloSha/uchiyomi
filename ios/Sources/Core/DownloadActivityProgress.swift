import Foundation

/// Tracks the chapters handed to URLSession together. Keep completed entries until the last
/// transfer finishes, even when the reader has already imported and released their files.
struct DownloadActivityProgress: Codable {
    struct Chapter: Codable {
        let profile: UUID
        var state: OfflineTransferStore.State
        var received: Int64
        var expected: Int64?
    }

    struct Snapshot: Equatable {
        let id: UUID
        let total: Int
        let transferred: Int
        let failed: Int
        let receivedBytes: Int64
        let expectedBytes: Int64?
        var updatedAt: Date?
        // A chapter is one unit of work, subdivided so a small transfer can
        // move the bar before the other requests have response headers.
        static let unitsPerChapter: Int64 = 1_000_000
        var partialUnits: Int64 = 0
        var measuredChapters = 0
        var finished: Bool { transferred + failed == total }
    }

    private(set) var id = UUID()
    private(set) var chapters: [UUID: Chapter] = [:]
    var updatedAt: Date?
    var snapshot: Snapshot {
        var transferred = 0, failed = 0
        var received: Int64 = 0, expected: Int64? = 0
        var partialUnits: Int64 = 0, measured = 0
        for chapter in chapters.values {
            if chapter.state == .ready { transferred += 1 }
            if chapter.state == .failed { failed += 1 }
            received += chapter.received
            guard let bytes = chapter.expected, bytes > 0 else { expected = nil; continue }
            expected = expected.map { $0 + bytes }
            measured += 1
            // A restored job can be queued with a previous progress sample.
            // Only a validated, ready file earns the final unit.
            if chapter.state == .queued || chapter.state == .transferring {
                let fraction = Double(min(bytes, max(0, chapter.received))) / Double(bytes)
                let units = Int64(fraction * Double(Snapshot.unitsPerChapter))
                partialUnits += min(units, Snapshot.unitsPerChapter - 1)
            }
        }
        return Snapshot(id: id, total: chapters.count, transferred: transferred, failed: failed,
                        receivedBytes: received, expectedBytes: expected, updatedAt: updatedAt,
                        partialUnits: partialUnits, measuredChapters: measured)
    }

    mutating func record(_ job: OfflineTransferStore.Job) {
        var chapter = chapters[job.attempt] ?? Chapter(profile: job.profile, state: job.state, received: 0)
        chapter.state = job.state
        if job.state == .ready { chapter.received = job.bytes; chapter.expected = job.bytes }
        chapters[job.attempt] = chapter
    }

    @discardableResult
    mutating func progress(_ attempt: UUID, received: Int64, expected: Int64) -> Bool {
        guard var chapter = chapters[attempt], chapter.state == .queued || chapter.state == .transferring else { return false }
        let bytes = max(chapter.received, received)
        // The daemon may return unknown counts while reconnecting to an existing task.
        let length = (expected > 0 ? expected : chapter.expected).map { max(bytes, $0) }
        guard chapter.received != bytes || chapter.expected != length else { return false }
        chapter.state = .transferring
        chapter.received = bytes
        chapter.expected = length
        chapters[attempt] = chapter
        return true
    }

    mutating func remove(_ attempt: UUID) { chapters.removeValue(forKey: attempt) }
    mutating func removeProfile(_ profile: UUID) { chapters = chapters.filter { $0.value.profile != profile } }

    mutating func reconcile(_ jobs: [OfflineTransferStore.Job]) {
        let existing = Set(jobs.map(\.attempt))
        for (attempt, chapter) in chapters where !existing.contains(attempt)
            && (chapter.state == .queued || chapter.state == .transferring) {
            chapters[attempt]?.state = .failed
        }
        for job in jobs where chapters[job.attempt] != nil || job.active { record(job) }
    }
}

/// Accessed only on the background session's serial delegate queue. ActivityKit is optional;
/// neither its availability nor a presentation error can fail a download.
final class DownloadActivityReporter {
    typealias Snapshot = DownloadActivityProgress.Snapshot
    typealias Sink = (Snapshot?, _ canStart: Bool) async -> Void

    private let file: URL
    private let sink: Sink
    private let queue: DispatchQueue
    private var deferred: DispatchWorkItem?
    private var dirty = false
    private var batch: DownloadActivityProgress
    private var lastPublish = -Double.infinity
    private(set) var delivery: Task<Void, Never>?

    init(root: URL, jobs: [OfflineTransferStore.Job], queue: DispatchQueue, sink: @escaping Sink) {
        file = root.appendingPathComponent("live-activity.json")
        self.sink = sink
        self.queue = queue
        let saved = (try? Data(contentsOf: file)).flatMap { try? JSONDecoder().decode(DownloadActivityProgress.self, from: $0) }
        let newWave = saved?.snapshot.finished != false && jobs.contains(where: \.active)
        batch = newWave ? DownloadActivityProgress() : saved ?? DownloadActivityProgress()
        // An imported chapter may no longer have its transfer record; the checkpoint keeps its count.
        batch.reconcile(jobs)
        // Reopening an unchanged checkpoint must not make old progress look current.
        if saved?.snapshot != batch.snapshot {
            batch.updatedAt = Date()
        } else if batch.updatedAt == nil {
            // Checkpoints written before the timestamp was added.
            batch.updatedAt = try? file.resourceValues(forKeys: [.contentModificationDateKey]).contentModificationDate
        }
        dirty = true
        // Restoration can update an existing display, but only a new enqueue may
        // start foreground work. In particular, a URLSession wake isn't a tap.
        flush()
    }

    var hasPendingTransfers: Bool {
        batch.chapters.values.contains { $0.state == .queued || $0.state == .transferring }
    }

    func enqueue(_ job: OfflineTransferStore.Job) {
        let start = batch.chapters.isEmpty || batch.snapshot.finished
        if start { batch = DownloadActivityProgress() }
        batch.record(job)
        changed(immediate: start, canStart: start)
    }

    func progress(taskKey: String?, received: Int64, expected: Int64) {
        guard let last = taskKey?.split(separator: "/").last, let attempt = UUID(uuidString: String(last)),
              batch.progress(attempt, received: received, expected: expected) else { return }
        changed(checkpoint: false)
    }

    func record(_ job: OfflineTransferStore.Job) {
        guard batch.chapters[job.attempt]?.state != job.state, batch.chapters[job.attempt] != nil else { return }
        batch.record(job)
        changed(immediate: batch.snapshot.finished)
    }

    func remove(_ job: OfflineTransferStore.Job) {
        // A ready chapter is released as soon as the reader imports it. It still counts.
        guard job.active, batch.chapters[job.attempt] != nil else { return }
        batch.remove(job.attempt)
        changed(immediate: batch.snapshot.finished)
    }

    func removeProfile(_ profile: UUID) {
        guard batch.chapters.values.contains(where: { $0.profile == profile }) else { return }
        batch.removeProfile(profile)
        changed(immediate: true)
    }

    private func changed(immediate: Bool = false, canStart: Bool = false, checkpoint: Bool = true) {
        batch.updatedAt = Date()
        dirty = true
        // Structural changes can be followed by the web reader deleting the staged file.
        // Persist their counts immediately; subsequent byte callbacks can be coalesced.
        let delay = 5 - (ProcessInfo.processInfo.systemUptime - lastPublish)
        if immediate || delay <= 0 {
            flush(canStart: canStart)
            return
        }
        if checkpoint { save() }
        if deferred == nil {
            let item = DispatchWorkItem { [weak self] in self?.flush() }
            deferred = item
            queue.asyncAfter(deadline: .now() + delay, execute: item)
        }
    }

    private func save() {
        if batch.chapters.isEmpty { try? FileManager.default.removeItem(at: file) }
        else {
            // The transfer store creates this protected directory before the first enqueue.
            try? JSONEncoder().encode(batch).write(to: file, options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])
        }
    }

    func flush(canStart: Bool = false) {
        deferred?.cancel()
        deferred = nil
        guard dirty else { return }
        dirty = false
        save()
        let snapshot = batch.chapters.isEmpty ? nil : batch.snapshot
        lastPublish = ProcessInfo.processInfo.systemUptime
        let prior = delivery
        delivery = Task { [sink] in
            await prior?.value
            await sink(snapshot, canStart)
        }
    }
}

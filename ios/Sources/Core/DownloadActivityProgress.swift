import Foundation

/// Tracks the chapters handed to URLSession together. Keep completed entries until the last
/// transfer finishes, even when the reader has already imported and released their files.
struct DownloadActivityProgress {
    struct Chapter {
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
        // A chapter is one unit of work, subdivided so a small transfer can
        // move the bar before the other requests have response headers.
        static let unitsPerChapter: Int64 = 1_000_000
        var partialUnits: Int64 = 0
        var measuredChapters = 0
        var finished: Bool { transferred + failed == total }
    }

    let id = UUID()
    private(set) var chapters: [UUID: Chapter] = [:]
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
            // Only a validated, ready file earns the final unit.
            if chapter.state == .queued || chapter.state == .transferring {
                let fraction = Double(min(bytes, max(0, chapter.received))) / Double(bytes)
                let units = Int64(fraction * Double(Snapshot.unitsPerChapter))
                partialUnits += min(units, Snapshot.unitsPerChapter - 1)
            }
        }
        return Snapshot(id: id, total: chapters.count, transferred: transferred, failed: failed,
                        receivedBytes: received, expectedBytes: expected,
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
}

/// Only a foreground enqueue can start system tracking. The underlying jobs and files
/// survive a process restart in OfflineTransferStore. Display counters stay in memory.
final class DownloadActivityReporter {
    typealias Snapshot = DownloadActivityProgress.Snapshot
    typealias Sink = (Snapshot?, _ canStart: Bool) async -> Void

    private let sink: Sink
    private let queue: DispatchQueue
    private var deferred: DispatchWorkItem?
    private var dirty = false
    private var batch = DownloadActivityProgress()
    private var lastPublish = -Double.infinity
    private(set) var delivery: Task<Void, Never>?

    init(jobs: [OfflineTransferStore.Job], queue: DispatchQueue, sink: @escaping Sink) {
        self.sink = sink
        self.queue = queue
        for job in jobs where job.active { batch.record(job) }
        if !batch.chapters.isEmpty { changed(immediate: true) }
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
        changed()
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

    private func changed(immediate: Bool = false, canStart: Bool = false) {
        dirty = true
        let delay = 5 - (ProcessInfo.processInfo.systemUptime - lastPublish)
        if immediate || delay <= 0 {
            flush(canStart: canStart)
            return
        }
        if deferred == nil {
            let item = DispatchWorkItem { [weak self] in self?.flush() }
            deferred = item
            queue.asyncAfter(deadline: .now() + delay, execute: item)
        }
    }

    func flush(canStart: Bool = false) {
        deferred?.cancel()
        deferred = nil
        guard dirty else { return }
        dirty = false
        let snapshot = batch.chapters.isEmpty ? nil : batch.snapshot
        lastPublish = ProcessInfo.processInfo.systemUptime
        let prior = delivery
        delivery = Task { [sink] in
            await prior?.value
            await sink(snapshot, canStart)
        }
    }
}

import Foundation
import Testing
@testable import UchiyomiCore

struct DownloadActivityTests {
    private func job(profile: UUID = UUID()) -> OfflineTransferStore.Job {
        .init(profile: profile, id: UUID(), attempt: UUID(), origin: URL(string: "https://example.test")!,
              ownerId: "reader", bookId: "chapter")
    }

    @Test func unknownLengthsAndIndependentCompletions() throws {
        var batch = DownloadActivityProgress()
        var first = job(), second = job()
        batch.record(first)
        batch.record(second)
        batch.progress(first.attempt, received: 25, expected: 100)
        #expect(batch.snapshot.expectedBytes == nil)
        #expect(batch.snapshot.receivedBytes == 25)
        batch.progress(second.attempt, received: 30, expected: 80)
        #expect(batch.snapshot.expectedBytes == 180)
        first.state = .ready
        first.bytes = 100
        batch.record(first)
        // A delayed progress callback and an already imported job cannot erase a completion.
        batch.progress(first.attempt, received: 50, expected: 100)
        batch.reconcile([second])
        let restored = try JSONDecoder().decode(DownloadActivityProgress.self, from: JSONEncoder().encode(batch))
        #expect(restored.snapshot == batch.snapshot)
        #expect(batch.snapshot.transferred == 1)
        #expect(batch.snapshot.receivedBytes == 130)
        #expect(!batch.snapshot.finished)
        second.state = .failed
        batch.record(second)
        #expect(batch.snapshot.failed == 1)
        #expect(batch.snapshot.finished)
    }

    @Test func mixedProgressSurvivesRestorationAndOnlyReadyChaptersGetFullCredit() throws {
        var batch = DownloadActivityProgress()
        var first = job(), second = job()
        let third = job()
        for item in [first, second, third] { batch.record(item) }
        let unit = DownloadActivityProgress.Snapshot.unitsPerChapter
        batch.progress(first.attempt, received: 5, expected: 20)
        batch.progress(second.attempt, received: 600, expected: 800)
        batch.progress(third.attempt, received: 4_000, expected: -1)
        #expect(batch.snapshot.measuredChapters == 2)
        #expect(batch.snapshot.partialUnits == unit)
        #expect(batch.snapshot.transferred == 0)
        #expect(batch.snapshot.expectedBytes == nil)
        var restored = try JSONDecoder().decode(DownloadActivityProgress.self, from: JSONEncoder().encode(batch))
        restored.reconcile([first, second, third])
        #expect(restored.snapshot == batch.snapshot)
        restored.progress(first.attempt, received: 20, expected: 20)
        #expect(restored.snapshot.partialUnits == unit - 1 + 3 * unit / 4)
        first.state = .ready
        first.bytes = 20
        restored.record(first)
        #expect(restored.snapshot.transferred == 1)
        #expect(restored.snapshot.partialUnits == 3 * unit / 4)
        second.state = .failed
        restored.record(second)
        #expect(restored.snapshot.partialUnits == 0)
        #expect(restored.snapshot.failed == 1)
    }

    @Test func daemonSamplesKeepKnownProgressAndIgnoreUnchangedCounters() {
        var batch = DownloadActivityProgress()
        let first = job()
        batch.record(first)
        func sample(_ bytes: Int64, expected: Int64) -> Bool {
            batch.progress(first.attempt, received: bytes, expected: expected)
        }
        #expect(sample(25, expected: 100))
        let original = batch.snapshot
        #expect(!sample(0, expected: -1))
        #expect(!sample(25, expected: 100))
        #expect(batch.snapshot == original)
        #expect(sample(50, expected: -1))
        #expect(batch.snapshot.receivedBytes == 50 && batch.snapshot.expectedBytes == 100)
    }

    @Test func publishedByteProgressSurvivesProcessRestart() async throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: root) }
        let item = job()
        let queue = DispatchQueue(label: "activity-checkpoint-test")
        actor Captures {
            var last: DownloadActivityProgress.Snapshot?
            func receive(_ state: DownloadActivityProgress.Snapshot?) { last = state }
        }
        let captured = Captures()
        let sink: DownloadActivityReporter.Sink = { state, _ in await captured.receive(state) }
        let prior = DownloadActivityReporter(root: root, jobs: [item], queue: queue, sink: sink)
        prior.progress(taskKey: item.taskKey, received: 500, expected: 1200)
        prior.flush()
        await prior.delivery?.value
        let published = try #require(await captured.last)
        #expect(published.receivedBytes == 500 && published.expectedBytes == 1200)
        #expect(published.updatedAt != nil)
        let restored = DownloadActivityReporter(root: root, jobs: [item], queue: queue, sink: sink)
        await restored.delivery?.value
        #expect(await captured.last == published)
    }

    @Test func legacyCheckpointUsesFileDateUntilProgressChanges() async throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: root) }
        let item = job()
        var saved = DownloadActivityProgress()
        saved.record(item)
        saved.progress(item.attempt, received: 500, expected: -1)
        let file = root.appendingPathComponent("live-activity.json")
        try JSONEncoder().encode(saved).write(to: file)
        let old = Date(timeIntervalSince1970: 1_700_000_000)
        try FileManager.default.setAttributes([.modificationDate: old], ofItemAtPath: file.path)
        func timestamp() throws -> Date? {
            try JSONDecoder().decode(DownloadActivityProgress.self, from: Data(contentsOf: file)).updatedAt
        }
        let reporter = DownloadActivityReporter(root: root, jobs: [item], queue: .init(label: "activity-restore")) { _, _ in }
        reporter.progress(taskKey: item.taskKey, received: 500, expected: -1)
        reporter.flush()
        #expect(try timestamp() == old)
        reporter.progress(taskKey: item.taskKey, received: 900, expected: -1)
        reporter.flush()
        await reporter.delivery?.value
        let updated = try #require(try timestamp())
        #expect(updated > old)
    }

    @Test func reconnectReconcilesMissingTasksAndProfileRemoval() {
        var batch = DownloadActivityProgress()
        let removed = job(), kept = job()
        batch.record(removed)
        batch.record(kept)
        batch.reconcile([kept])
        #expect(batch.snapshot.failed == 1)
        batch.removeProfile(removed.profile)
        #expect(batch.snapshot.failed == 0)
        #expect(batch.snapshot.total == 1)
        batch.remove(kept.attempt)
        #expect(batch.chapters.isEmpty)
    }

    @Test func backgroundRelaunchFinishesTheExistingActivityAfterImport() async throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: root) }
        actor Captures {
            var events: [(DownloadActivityProgress.Snapshot?, Bool)] = []
            func receive(_ state: DownloadActivityProgress.Snapshot?, start: Bool) { events.append((state, start)) }
        }
        let captured = Captures()
        let queue = DispatchQueue(label: "activity-test")
        let sink: DownloadActivityReporter.Sink = { await captured.receive($0, start: $1) }
        let reporter = DownloadActivityReporter(root: root, jobs: [], queue: queue, sink: sink)
        var a = job(), b = job()
        reporter.enqueue(a)
        reporter.enqueue(b)
        a.state = .ready
        a.bytes = 40
        reporter.record(a)
        reporter.remove(a)
        await reporter.delivery?.value
        let first = try #require(await captured.events.first(where: { $0.1 })?.0)
        let restarted = DownloadActivityReporter(root: root, jobs: [b], queue: queue, sink: sink)
        b.state = .ready
        b.bytes = 55
        restarted.record(b)
        await restarted.delivery?.value
        let last = try #require(await captured.events.last?.0)
        #expect(first.id == last.id)
        #expect(last.finished && last.transferred == 2 && last.receivedBytes == 95)
        #expect(await captured.events.filter { $0.1 }.count == 1)
        restarted.enqueue(job())
        await restarted.delivery?.value
        let next = try #require(await captured.events.last?.0)
        #expect(next.id != first.id && next.total == 1 && !next.finished)
    }

    @Test func restoringUncheckpointedJobsDoesNotStartForegroundTracking() async throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: root) }
        var starts: [Bool] = []
        let reporter = DownloadActivityReporter(root: root, jobs: [job()], queue: .init(label: "restore")) { _, start in
            starts.append(start)
        }
        await reporter.delivery?.value
        #expect(starts == [false])
    }
}

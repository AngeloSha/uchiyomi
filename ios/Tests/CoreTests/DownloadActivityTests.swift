import Foundation
import Testing
@testable import UchiyomiCore

struct DownloadActivityTests {
    private func job(profile: UUID = UUID()) -> OfflineTransferStore.Job {
        .init(profile: profile, id: UUID(), attempt: UUID(), origin: URL(string: "https://example.test")!,
              ownerId: "reader", bookId: "chapter")
    }

    @Test func unknownLengthsAndIndependentCompletions() {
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
        #expect(batch.snapshot.transferred == 1)
        #expect(batch.snapshot.receivedBytes == 130)
        #expect(!batch.snapshot.finished)
        second.state = .failed
        batch.record(second)
        #expect(batch.snapshot.failed == 1)
        #expect(batch.snapshot.finished)
    }

    @Test func mixedProgressOnlyGivesReadyChaptersFullCredit() {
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
        batch.progress(first.attempt, received: 20, expected: 20)
        #expect(batch.snapshot.partialUnits == unit - 1 + 3 * unit / 4)
        first.state = .ready
        first.bytes = 20
        batch.record(first)
        #expect(batch.snapshot.transferred == 1)
        #expect(batch.snapshot.partialUnits == 3 * unit / 4)
        second.state = .failed
        batch.record(second)
        #expect(batch.snapshot.partialUnits == 0)
        #expect(batch.snapshot.failed == 1)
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

    @Test func removingProfileDropsItsPendingTransfers() {
        var batch = DownloadActivityProgress()
        let removed = job(), kept = job()
        batch.record(removed)
        batch.record(kept)
        batch.removeProfile(removed.profile)
        #expect(batch.snapshot.total == 1)
        batch.remove(kept.attempt)
        #expect(batch.chapters.isEmpty)
    }

    @Test func releasedChaptersStillCountUntilTheBatchFinishes() async throws {
        actor Captures {
            var events: [(DownloadActivityProgress.Snapshot?, Bool)] = []
            func receive(_ state: DownloadActivityProgress.Snapshot?, start: Bool) { events.append((state, start)) }
        }
        let captured = Captures()
        let queue = DispatchQueue(label: "activity-test")
        let sink: DownloadActivityReporter.Sink = { await captured.receive($0, start: $1) }
        let reporter = DownloadActivityReporter(jobs: [], queue: queue, sink: sink)
        var a = job(), b = job()
        reporter.enqueue(a)
        reporter.enqueue(b)
        a.state = .ready
        a.bytes = 40
        reporter.record(a)
        reporter.remove(a)
        await reporter.delivery?.value
        let first = try #require(await captured.events.first(where: { $0.1 })?.0)
        b.state = .ready
        b.bytes = 55
        reporter.record(b)
        await reporter.delivery?.value
        let last = try #require(await captured.events.last?.0)
        #expect(first.id == last.id)
        #expect(last.finished && last.transferred == 2 && last.receivedBytes == 95)
        #expect(await captured.events.filter { $0.1 }.count == 1)
        reporter.enqueue(job())
        await reporter.delivery?.value
        let next = try #require(await captured.events.last?.0)
        #expect(next.id != first.id && next.total == 1 && !next.finished)
    }

    @Test func restoringPendingJobsDoesNotStartForegroundTracking() async {
        let pending = job()
        var released = job()
        released.state = .ready
        actor Captures {
            var totals: [Int] = []
            func receive(_ state: DownloadActivityProgress.Snapshot?, _ start: Bool) {
                #expect(!start)
                if let state { totals.append(state.total) }
            }
        }
        let events = Captures()
        let reporter = DownloadActivityReporter(jobs: [pending, released], queue: .init(label: "restore")) { state, start in
            await events.receive(state, start)
        }
        await reporter.delivery?.value
        #expect(await events.totals == [1])
    }
}

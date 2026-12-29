import ActivityKit
import XCTest
@testable import Uchiyomi

@available(iOS 26.0, *)
@MainActor
final class DownloadTrackingTests: XCTestCase {
    private final class Job: DownloadTrackingTask {
        let progress = Progress(totalUnitCount: 0)
        var expirationHandler: (() -> Void)?
        var subtitle = ""
        var results = [Bool]()
        func updateTitle(_ title: String, subtitle: String) { self.subtitle = subtitle }
        func setTaskCompleted(success: Bool) { results.append(success) }
    }

    private let id = UUID()
    private var launches: [DownloadTracking.Launch] = []
    private var samples = 0
    private func tracker(eligible: Bool = true, diagnosticURL: URL? = nil) -> DownloadTracking {
        DownloadTracking(eligible: { eligible }, submit: { [weak self] _, _, launch in
            self?.launches.append(launch)
        }, refresh: { [weak self] in self?.samples += 1 }, diagnosticURL: diagnosticURL)
    }

    private func snapshot(_ transferred: Int, bytes: Int64 = 0, expected: Int64? = nil,
                          failed: Int = 0, batch: UUID? = nil) -> DownloadTracking.Snapshot {
        .init(id: batch ?? id, total: 4, transferred: transferred, failed: failed,
              receivedBytes: bytes, expectedBytes: expected)
    }

    func testPermittedIdentifierMatchesInstalledApp() throws {
        let bundle = try XCTUnwrap(Bundle.main.bundleIdentifier)
        XCTAssertEqual(Bundle.main.object(forInfoDictionaryKey: "BGTaskSchedulerPermittedIdentifiers") as? [String],
                       [bundle + ".downloads.*"])
    }

    // Opt in on a disposable foreground simulator. Scheduling can legitimately
    // be unavailable there, in which case the caller must receive a rejection.
    func testSystemSchedulerRespondsToImmediateRequest() async throws {
        try XCTSkipUnless(ProcessInfo.processInfo.environment["UCHI_TEST_CONTINUED_PROCESSING"] == "1")
        XCTAssertTrue(ActivityAuthorizationInfo().areActivitiesEnabled, "Enable Live Activities on the disposable test simulator.")
        let response = expectation(description: "Immediate scheduling decision")
        DownloadTracking.schedule(id, subtitle: "Testing progress") { task in
            if let task {
                task.expirationHandler = {}
                task.progress.totalUnitCount = 1
                task.progress.completedUnitCount = 1
                task.setTaskCompleted(success: true)
                print("Continued processing launched on this simulator")
            } else {
                print("Continued processing declined on this simulator")
            }
            response.fulfill()
        }
        await fulfillment(of: [response], timeout: 10)
    }

    func testOneTrackerUsesLatestCountsAndFinishesOnce() async throws {
        let tracker = tracker(), job = Job()
        tracker.present(snapshot(0), canStart: true)
        tracker.present(snapshot(1, bytes: 1_200_000), canStart: false)
        try XCTUnwrap(launches.first)(job)
        for _ in 0..<100 where samples == 0 { await Task.yield() }
        XCTAssertEqual(samples, 1)
        XCTAssertEqual(job.progress.totalUnitCount, 4)
        XCTAssertEqual(job.progress.completedUnitCount, 1)
        XCTAssertTrue(job.subtitle.contains("1 of 4"))
        XCTAssertTrue(job.subtitle.contains("MB"))
        tracker.present(snapshot(2, bytes: 30, expected: 50), canStart: false)
        XCTAssertEqual(job.progress.totalUnitCount, 50)
        XCTAssertEqual(job.progress.completedUnitCount, 30)
        tracker.present(snapshot(4, bytes: 50, expected: 50), canStart: false)
        tracker.present(nil, canStart: false)
        XCTAssertNil(job.expirationHandler)
        XCTAssertEqual(job.results, [true])
        XCTAssertEqual(launches.count, 1)
    }

    func testTrackerAdvancesWithTwentyMeasuredAndTenQueuedChapters() throws {
        let url = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: url) }
        var batch = DownloadActivityProgress()
        let chapters = (0..<30).map { index in
            OfflineTransferStore.Job(profile: id, id: UUID(), attempt: UUID(),
                origin: URL(string: "https://example.test")!, ownerId: "reader", bookId: String(index))
        }
        for chapter in chapters { batch.record(chapter) }
        let tracker = tracker(diagnosticURL: url), job = Job()
        tracker.present(batch.snapshot, canStart: true)
        try XCTUnwrap(launches.first)(job)
        for chapter in chapters.prefix(20) {
            batch.progress(chapter.attempt, received: 25, expected: 100)
        }
        tracker.present(batch.snapshot, canStart: false)
        XCTAssertNil(batch.snapshot.expectedBytes)
        XCTAssertEqual(job.progress.fractionCompleted, 5.0 / 30, accuracy: 0.000001)
        XCTAssertTrue(job.subtitle.contains("0 of 30"))
        let before = job.progress.fractionCompleted
        for chapter in chapters.suffix(10) {
            batch.progress(chapter.attempt, received: 100, expected: 1_000_000)
        }
        tracker.present(batch.snapshot, canStart: false)
        XCTAssertGreaterThan(job.progress.fractionCompleted, before)
        XCTAssertTrue(job.results.isEmpty)
        tracker.present(nil, canStart: false)
        let record = try XCTUnwrap(JSONSerialization.jsonObject(with: Data(contentsOf: url)) as? [String: Any])
        XCTAssertEqual(record["progressAdvances"] as? Int, 2)
        XCTAssertEqual(record["measuredChapters"] as? Int, 30)
        XCTAssertEqual(record["fractionCompleted"] as? Double, job.progress.fractionCompleted)
        XCTAssertNotNil(record["secondsSinceAdvance"])

        // The next batch may have a byte total from its first report.
        let next = Job()
        tracker.present(snapshot(0, bytes: 25, expected: 100, batch: UUID()), canStart: true)
        try XCTUnwrap(launches.last)(next)
        XCTAssertEqual(next.progress.fractionCompleted, 0.25)
        tracker.present(nil, canStart: false)
    }

    func testDelayedLaunchStillTracksSameBatch() async throws {
        let tracker = tracker(), job = Job()
        tracker.present(snapshot(0), canStart: true)
        let launch = try XCTUnwrap(launches.first)
        // Simulate the scheduler launching after the former five-second cutoff.
        try await Task.sleep(for: .milliseconds(5_200))
        tracker.present(snapshot(0, bytes: 7_355_795), canStart: false)
        launch(job)
        XCTAssertTrue(job.results.isEmpty)
        XCTAssertTrue(job.subtitle.contains("0 of 4"))
        XCTAssertTrue(job.subtitle.contains("MB"))
        tracker.present(snapshot(4, bytes: 20_000_000), canStart: false)
        XCTAssertEqual(job.results, [true])
    }

    func testDeclineStopsOnlyTrackingAndAllowsTheNextBatch() throws {
        let tracker = tracker()
        tracker.present(snapshot(0), canStart: true)
        tracker.present(snapshot(1), canStart: false)
        let launch = try XCTUnwrap(launches.first)
        launch(nil)
        let late = Job()
        launch(late)
        XCTAssertEqual(late.results, [false])
        tracker.present(snapshot(2), canStart: true)
        tracker.present(snapshot(4), canStart: false)
        XCTAssertEqual(launches.count, 1)
        XCTAssertEqual(samples, 0)

        let next = UUID(), job = Job()
        tracker.present(snapshot(0, batch: next), canStart: true)
        XCTAssertEqual(launches.count, 2)
        try XCTUnwrap(launches.last)(job)
        tracker.present(snapshot(4, batch: next), canStart: false)
        XCTAssertEqual(job.results, [true])
    }

    func testRestoredAndIneligibleBatchesDoNotScheduleTasks() {
        tracker().present(snapshot(0), canStart: false)
        tracker(eligible: false).present(snapshot(0), canStart: true)
        XCTAssertTrue(launches.isEmpty)
        XCTAssertEqual(samples, 0)
    }

    func testExpirationDoesNotRestartTracking() async throws {
        let url = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: url) }
        let tracker = tracker(diagnosticURL: url), job = Job()
        tracker.present(snapshot(0), canStart: true)
        try XCTUnwrap(launches.first)(job)
        let launch = try XCTUnwrap(JSONSerialization.jsonObject(with: Data(contentsOf: url)) as? [String: Any])
        XCTAssertEqual(launch["event"] as? String, "tracking")
        tracker.present(snapshot(0, bytes: 12345), canStart: false)
        let expire = try XCTUnwrap(job.expirationHandler)
        expire()
        for _ in 0..<100 where job.results.isEmpty { await Task.yield() }
        XCTAssertEqual(job.results, [false])
        tracker.present(snapshot(2), canStart: false)
        tracker.present(snapshot(3), canStart: true)
        XCTAssertEqual(launches.count, 1)
        let data = try Data(contentsOf: url)
        let record = try XCTUnwrap(JSONSerialization.jsonObject(with: data) as? [String: Any])
        XCTAssertEqual(record["event"] as? String, "expired")
        XCTAssertEqual(record["failed"] as? Int, 0)
        XCTAssertEqual(record["receivedBytes"] as? Int, 12345)
        XCTAssertEqual(record["knownLength"] as? Bool, false)
        XCTAssertFalse(String(decoding: data, as: UTF8.self).contains(id.uuidString))
    }

    func testCancelBeforeLaunchAndFailureOnNextBatch() throws {
        let tracker = tracker()
        tracker.present(snapshot(0), canStart: true)
        let first = try XCTUnwrap(launches.first)
        tracker.present(nil, canStart: false)
        let next = UUID()
        tracker.present(snapshot(0, batch: next), canStart: true)
        let stale = Job(), active = Job()
        first(stale)
        XCTAssertEqual(stale.results, [false])
        try XCTUnwrap(launches.last)(active)
        tracker.present(snapshot(3, failed: 1, batch: next), canStart: false)
        XCTAssertEqual(active.results, [false])
    }
}

import ActivityKit
import XCTest
@testable import Uchiyomi

@MainActor
final class DownloadLiveActivityTests: XCTestCase {
    func testProgressUsesChaptersOnlyAfterTheFirstUnknownLengthTransferCompletes() {
        func progress(_ transferred: Int, expected: Int64?) -> Double? {
            DownloadActivityAttributes.ContentState(total: 32, transferred: transferred, failed: 0,
                receivedBytes: 13_000_000, expectedBytes: expected).transferProgress
        }
        XCTAssertNil(progress(0, expected: nil))
        XCTAssertEqual(progress(9, expected: nil), 9.0 / 32)
        XCTAssertEqual(progress(0, expected: 52_000_000), 0.25)
    }

    // Opt in with TEST_RUNNER_UCHI_TEST_DOWNLOAD_LIVE_ACTIVITY=1 on a disposable simulator.
    func testActivityReportsTransferProgressAndEnds() async throws {
        try XCTSkipUnless(ProcessInfo.processInfo.environment["UCHI_TEST_DOWNLOAD_LIVE_ACTIVITY"] == "1",
                          "Requires a foreground test host on a disposable simulator with Live Activities enabled.")
        try XCTSkipUnless(DownloadLiveActivity.TransferActivity.activities.isEmpty, "Use a fresh test installation.")
        XCTAssertTrue(ActivityAuthorizationInfo().areActivitiesEnabled)

        let batch = UUID()
        let reportedAt = Date(timeIntervalSince1970: Date().timeIntervalSince1970.rounded(.down) - 30)
        func snapshot(transferred: Int, bytes: Int64) -> DownloadActivityProgress.Snapshot {
            .init(id: batch, total: 2, transferred: transferred, failed: 0, receivedBytes: bytes,
                  expectedBytes: 1024, updatedAt: reportedAt)
        }

        await DownloadLiveActivity.present(snapshot(transferred: 0, bytes: 0), canStart: true)
        let activity = try await eventually("The system did not start a Live Activity for the batch.") {
            DownloadLiveActivity.TransferActivity.activities.first { $0.attributes.batchID == batch.uuidString }
        }
        addTeardownBlock { await activity.end(nil, dismissalPolicy: .immediate) }

        await DownloadLiveActivity.present(snapshot(transferred: 1, bytes: 768), canStart: false)
        _ = try await eventually("The active download did not report the updated chapter and byte counts.") {
            let current = DownloadLiveActivity.TransferActivity.activities
            guard current.count == 1, let active = current.first, active.id == activity.id,
                  active.content.staleDate == reportedAt.addingTimeInterval(90),
                  active.content.state == .init(total: 2, transferred: 1, failed: 0, receivedBytes: 768,
                                                 expectedBytes: 1024, updatedAt: reportedAt)
            else { return nil as Bool? }
            return true
        }

        await DownloadLiveActivity.present(snapshot(transferred: 2, bytes: 1024), canStart: false)
        _ = try await eventually("The activity did not report the final transfer state and end.") {
            guard activity.activityState == .ended || activity.activityState == .dismissed,
                  activity.content.staleDate == nil,
                  activity.content.state == .init(total: 2, transferred: 2, failed: 0, receivedBytes: 1024,
                                                   expectedBytes: 1024, updatedAt: reportedAt)
            else { return nil as Bool? }
            return true
        }
    }

    private func eventually<T>(_ message: String, file: StaticString = #filePath, line: UInt = #line,
                               _ check: () -> T?) async throws -> T {
        let clock = ContinuousClock()
        let deadline = clock.now.advanced(by: .seconds(10))
        while clock.now < deadline {
            if let value = check() { return value }
            try await Task.sleep(for: .milliseconds(100))
        }
        return try XCTUnwrap(check(), message, file: file, line: line)
    }
}

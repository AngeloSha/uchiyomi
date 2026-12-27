import ActivityKit
import Foundation

enum DownloadLiveActivity {
    typealias TransferActivity = Activity<DownloadActivityAttributes>

    /// Called in transfer-event order, including when iOS wakes the wrapper to deliver a file.
    static func present(_ snapshot: DownloadActivityProgress.Snapshot?, canStart: Bool) async {
        let activities = TransferActivity.activities
        for activity in activities where activity.attributes.batchID != snapshot?.id.uuidString {
            await activity.end(nil, dismissalPolicy: .immediate)
        }
        guard let snapshot else { return }
        let state = DownloadActivityAttributes.ContentState(total: snapshot.total, transferred: snapshot.transferred,
            failed: snapshot.failed, receivedBytes: snapshot.receivedBytes, expectedBytes: snapshot.expectedBytes,
            updatedAt: snapshot.updatedAt)
        let staleDate = (snapshot.updatedAt ?? Date()).addingTimeInterval(90)
        let content = ActivityContent(state: state, staleDate: snapshot.finished ? nil : staleDate)
        if let activity = activities.first(where: { $0.attributes.batchID == snapshot.id.uuidString }) {
            if snapshot.finished {
                await activity.end(content, dismissalPolicy: .after(Date().addingTimeInterval(120)))
            } else {
                await activity.update(content)
            }
        } else if canStart && !snapshot.finished && ActivityAuthorizationInfo().areActivitiesEnabled {
            // A dismissed activity stays dismissed for the rest of these transfers.
            _ = try? TransferActivity.request(attributes: .init(batchID: snapshot.id.uuidString), content: content, pushType: nil)
        }
    }
}

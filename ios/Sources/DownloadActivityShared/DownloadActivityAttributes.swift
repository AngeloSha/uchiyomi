import ActivityKit
import Foundation

struct DownloadActivityAttributes: ActivityAttributes {
    let batchID: String

    struct ContentState: Codable, Hashable {
        let total: Int
        let transferred: Int
        let failed: Int
        let receivedBytes: Int64
        let expectedBytes: Int64?
        var updatedAt: Date?

        var byteProgress: Double? {
            guard let expectedBytes, expectedBytes > 0 else { return nil }
            return min(1, max(0, Double(receivedBytes) / Double(expectedBytes)))
        }

        // A streamed chapter may have no Content-Length. Avoid an empty bar while
        // bytes are arriving but no chapter has finished yet.
        var transferProgress: Double? {
            if let byteProgress { return byteProgress }
            guard transferred > 0, total > 0 else { return nil }
            return Double(transferred) / Double(total)
        }
    }
}

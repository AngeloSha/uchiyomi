import ActivityKit
import SwiftUI
import WidgetKit

private let downloadAccent = Color(red: 124 / 255, green: 92 / 255, blue: 1)

private extension DownloadActivityAttributes.ContentState {
    var finished: Bool { total > 0 && transferred + failed >= total }

    var symbol: String {
        if finished { return failed > 0 ? "exclamationmark.circle" : "checkmark.circle" }
        return "arrow.down.circle"
    }

    var chapterSummary: Text {
        if failed > 0 {
            return Text("\(transferred) of \(total) transferred · \(failed) failed")
        }
        if transferred == 0 {
            return total == 1 ? Text("Downloading 1 chapter") : Text("Downloading \(total) chapters")
        }
        return Text("\(transferred) of \(total) transferred")
    }
}

private struct TransferProgress: View {
    let state: DownloadActivityAttributes.ContentState
    let isStale: Bool

    var body: some View {
        VStack(alignment: .leading, spacing: 5) {
            state.chapterSummary.font(.subheadline)
            if !state.finished {
                if let progress = state.transferProgress {
                    ProgressView(value: progress)
                        .tint(downloadAccent)
                        .accessibilityHidden(true)
                }
                if let expected = state.expectedBytes, expected > 0 {
                    Text("\(state.receivedBytes.formatted(.byteCount(style: .file))) of \(expected.formatted(.byteCount(style: .file)))")
                        .font(.caption).foregroundStyle(.secondary)
                } else if state.receivedBytes > 0 {
                    Text("\(state.receivedBytes.formatted(.byteCount(style: .file))) received")
                        .font(.caption).foregroundStyle(.secondary)
                }
                if isStale {
                    Group {
                        if let date = state.updatedAt {
                            Text("Last update at \(date, style: .time) · Open to refresh")
                        } else {
                            Text("Open Uchiyomi to refresh progress")
                        }
                    }
                    .font(.caption).foregroundStyle(.secondary)
                }
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }
}

@main
struct DownloadWidget: Widget {
    var body: some WidgetConfiguration {
        ActivityConfiguration(for: DownloadActivityAttributes.self) { context in
            VStack(alignment: .leading, spacing: 8) {
                Label("Uchiyomi downloads", systemImage: context.state.symbol)
                    .font(.headline)
                TransferProgress(state: context.state, isStale: context.isStale)
            }
            .padding()
            .accessibilityElement(children: .combine)
        } dynamicIsland: { context in
            DynamicIsland {
                DynamicIslandExpandedRegion(.leading) {
                    Image(systemName: context.state.symbol).foregroundStyle(downloadAccent)
                        .accessibilityHidden(true)
                }
                DynamicIslandExpandedRegion(.center) {
                    Text("Uchiyomi downloads").font(.headline)
                }
                DynamicIslandExpandedRegion(.bottom) {
                    TransferProgress(state: context.state, isStale: context.isStale)
                }
            } compactLeading: {
                Image(systemName: context.state.symbol)
                    .foregroundStyle(downloadAccent)
                    .accessibilityLabel("Uchiyomi downloads")
            } compactTrailing: {
                if context.isStale && !context.state.finished {
                    Image(systemName: "clock")
                        .accessibilityLabel("Waiting for a progress update")
                } else if let progress = context.state.byteProgress, !context.state.finished {
                    Text(progress, format: .percent.precision(.fractionLength(0)))
                        .monospacedDigit()
                } else {
                    Text("\(context.state.transferred)/\(context.state.total)")
                        .monospacedDigit()
                        .accessibilityLabel(context.state.chapterSummary)
                }
            } minimal: {
                Image(systemName: context.state.symbol)
                    .foregroundStyle(downloadAccent)
                    .accessibilityLabel("Uchiyomi downloads")
                    .accessibilityValue(context.state.chapterSummary)
            }
            .keylineTint(downloadAccent)
        }
    }
}

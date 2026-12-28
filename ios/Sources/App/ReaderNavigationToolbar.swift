import SwiftUI

/// Sample the system's preferred bar placement once, inside the reader's NavigationStack.
struct ReaderNavigationContainer<Content: View>: View {
    @ObservedObject var model: ReaderModel
    @ViewBuilder let content: (NativeNavigationLayout?) -> Content

    var body: some View {
        if #available(iOS 27.1, *) {
            DuoReaderNavigation(model: model, content: content)
        } else {
            content(nil).toolbar(.hidden, for: .navigationBar)
        }
    }
}

extension NativeNavigationLayout {
    static func resolve(verticalEdge: HorizontalEdge?, compactHeight: Bool, closedHinge: Bool,
                        orientation: UIInterfaceOrientation) -> Self {
        if verticalEdge != nil { return .side }
        if compactHeight && closedHinge && orientation.isLandscape { return .top }
        return .bottom
    }
}

@available(iOS 27.1, *)
private struct DuoReaderNavigation<Content: View>: View {
    @ObservedObject var model: ReaderModel
    let content: (NativeNavigationLayout?) -> Content
    @Environment(\.toolbarVerticalEdge) private var edge
    @Environment(\.verticalSizeClass) private var verticalSizeClass

    @State private var closedHinge = false
    @State private var orientation: UIInterfaceOrientation = .unknown

    var body: some View {
        let compact = verticalSizeClass == .compact
        // The extra posture check is only needed when the system has no preferred rail.
        let observeHinge = edge == nil && compact && model.webView != nil && model.progress == nil
        let layout = NativeNavigationLayout.resolve(verticalEdge: edge, compactHeight: compact,
                                                    closedHinge: closedHinge, orientation: orientation)
        let shown = layout.usesNativeToolbar && model.navigation?.showsNavigation == true
            && model.webView != nil && model.progress == nil && model.signInAvailability == nil && !model.showingServers
        content(layout)
            .toolbar(shown ? .visible : .hidden, for: .navigationBar)
            .toolbar {
                if shown, let state = model.navigation, let appearance = state.appearance {
                    if compact {
                        // The landscape cover can't fit the full stack. Separate labeled
                        // items let the system move individual actions into its overflow menu.
                        // The system caches the extracted button image for an item's lifetime.
                        // Recreate only the items whose displayed selection or tint changed.
                        let destinations = state.items.map { item in
                            let selected = state.selected.rawValue == item.id.rawValue
                            let color = selected ? appearance.accent : appearance.muted
                            return (key: "\(item.id.rawValue):\(selected):\(color)", item: item)
                        }
                        ForEach(destinations, id: \.key) { entry in
                            ToolbarItem(placement: .topBarTrailing) {
                                destination(entry.item, state: state, appearance: appearance)
                            }
                            .sharedBackgroundVisibility(.hidden)
                            .axisBehavior(layout == .top ? .horizontalOnly : .verticalPreferred)
                        }
                        ToolbarItem(placement: .topBarTrailing) {
                            more(state: state, appearance: appearance)
                        }
                        .sharedBackgroundVisibility(.hidden)
                        .axisBehavior(layout == .top ? .horizontalOnly : .verticalPreferred)
                    } else {
                        ToolbarItem(placement: .topBarTrailing) {
                            // Match Sidebar.tsx: 48pt tiles, 22pt glyphs, 12pt corners, 4pt gaps.
                            VStack(spacing: 4) {
                                ForEach(state.items) { item in destination(item, state: state, appearance: appearance) }
                                more(state: state, appearance: appearance)
                            }
                            .buttonStyle(.plain)
                            .fixedSize()
                            .opacity(state.blocked ? 0.4 : 1)
                        }
                        .sharedBackgroundVisibility(.hidden)
                        .axisBehavior(.verticalPreferred)
                    }
                }
            }
            .toolbarBackground(.hidden, for: .navigationBar)
            .onHingeChange(isEnabled: observeHinge) { _, context in
                closedHinge = context.hinge?.status == .closed
                readOrientation()
            }
            .onGeometryChange(for: CGSize.self) { $0.size } action: { _ in
                if observeHinge { readOrientation() }
            }
            .onChange(of: observeHinge) { _, enabled in
                if !enabled { closedHinge = false }
            }
    }

    private func readOrientation() {
        orientation = model.webView?.window?.windowScene?.effectiveGeometry.interfaceOrientation ?? .unknown
    }

    // Compact items need titles for the overflow menu. A Label inside the
    // custom rail can turn the entire stack into just its first bar button.
    @ViewBuilder
    private func toolbarLabel<Icon: View>(_ title: String, @ViewBuilder icon: () -> Icon) -> some View {
        if verticalSizeClass == .compact {
            Label { Text(title) } icon: { icon() }
        } else {
            icon()
        }
    }

    private func tile(_ id: String, appearance: ReaderNavigationAppearance, selected: Bool = false, badge: String? = nil) -> some View {
        let tint = ReaderNavigationAppearance.color(selected ? appearance.accent : appearance.muted)
        return NavigationGlyph(appearance: appearance, id: id, badge: badge, tint: verticalSizeClass == .compact ? tint : nil)
            .foregroundStyle(Color(uiColor: tint))
            .frame(width: 48, height: 48)
            .background(selected ? Color(uiColor: ReaderNavigationAppearance.color(appearance.selection)) : .clear,
                        in: RoundedRectangle(cornerRadius: 12, style: .circular))
            .overlay(alignment: .leading) {
                if selected {
                    RoundedRectangle(cornerRadius: 1)
                        .fill(Color(uiColor: ReaderNavigationAppearance.color(appearance.accent)))
                        .frame(width: 2, height: 32).offset(x: -6)
                }
            }
            .contentShape(Rectangle())
    }

    private func destination(_ item: ReaderNavigationItem, state: ReaderNavigationPresentation, appearance: ReaderNavigationAppearance) -> some View {
        let selected = state.selected.rawValue == item.id.rawValue
        return Button { model.navigationBridge?.request(item.id) } label: {
            toolbarLabel(item.label) {
                tile(item.id.rawValue, appearance: appearance, selected: selected, badge: item.badge)
            }
        }
        .tint(Color(uiColor: ReaderNavigationAppearance.color(selected ? appearance.accent : appearance.muted)))
        .opacity(item.enabled ? 1 : 0.35)
        .disabled(model.busy || state.blocked || !item.enabled)
        .accessibilityLabel(item.label)
        .accessibilityIdentifier("destination-\(item.id.rawValue)")
        .accessibilityValue(item.status ?? "")
        .accessibilityAddTraits(selected ? .isSelected : [])
    }

    private func more(state: ReaderNavigationPresentation, appearance: ReaderNavigationAppearance) -> some View {
        Menu {
            ForEach(state.secondary) { item in
                Button { model.navigationBridge?.request(item.id) } label: {
                    Label { Text(item.label) } icon: { NavigationGlyph(appearance: appearance, id: item.id.rawValue) }
                }.disabled(!item.enabled)
            }
        } label: {
            toolbarLabel(appearance.moreLabel) { tile("more", appearance: appearance) }
        }
        .tint(Color(uiColor: ReaderNavigationAppearance.color(appearance.muted)))
        .disabled(model.busy || state.blocked)
        .accessibilityLabel(appearance.moreLabel)
        .accessibilityIdentifier("navigation-more")
    }
}

private struct NavigationGlyph: View {
    let appearance: ReaderNavigationAppearance
    let id: String
    var badge: String? = nil
    var tint: UIColor? = nil
    var body: some View {
        if let image = appearance.image(id) {
            // A compact toolbar can extract the label image into a system bar button.
            // Carry its selected or muted color with the image through that conversion.
            let glyph = tint.map { image.withTintColor($0, renderingMode: .alwaysOriginal) } ?? image
            Image(uiImage: glyph).resizable().scaledToFit().frame(width: 22, height: 22)
                .overlay(alignment: .topTrailing) {
                    if let badge {
                        Text(badge).font(.system(size: 9, weight: .bold)).monospacedDigit()
                            .foregroundStyle(.black).padding(.horizontal, 3).padding(.vertical, 1)
                            .background(Color(uiColor: ReaderNavigationAppearance.color(appearance.accent)), in: RoundedRectangle(cornerRadius: 3))
                            .offset(x: 8, y: -8).accessibilityHidden(true)
                    }
                }
        }
    }
}

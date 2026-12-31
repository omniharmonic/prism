import PrismModels
import SwiftUI

/// Settings → Watch: Omni's voice there, and what may be approved there.
public struct WatchSettingsView: View {
    private let store: WatchSettingsStore
    /// Steps the watch's own settings use too.
    static let volumes = [(40, "Quiet"), (70, "Normal"), (100, "Loud")]

    public init(store: WatchSettingsStore) { self.store = store }

    public var body: some View {
        Form {
            switch store.phase {
            case .loading: Section { ProgressView().frame(maxWidth: .infinity) }
            case .unsupported:
                Section { Text("Your Prism server doesn’t have watch settings yet. Update it, then open this page again.") }
                    .accessibilityIdentifier("watch.unsupported")
            case .failed(let why):
                Section {
                    Text(why)
                    Button("Try Again") { Task { await store.load() } }
                }
            case .loaded: controls
            }
        }
        .formStyle(.grouped)
        .navigationTitle("Watch")
        .task { await store.load() }
    }

    @ViewBuilder private var controls: some View {
        Section {
            Toggle("Omni Speaks", isOn: Binding(get: { store.settings.speak }, set: { v in change(.init(speak: v)) }))
                .accessibilityIdentifier("watch.speak")
            if store.settings.speak {
                Picker("Volume", selection: Binding(get: { Self.step(store.settings.volume) }, set: { v in change(.init(volume: v)) })) {
                    ForEach(Self.volumes, id: \.0) { Text($0.1).tag($0.0) }
                }
                .accessibilityIdentifier("watch.volume")
            }
        } header: { Text("Voice") } footer: { Text("Omni reads its answers aloud on the watch.") }
        .disabled(store.isSaving)

        Section {
            picker("Omni Drafts", store.settings.omniApprovals, "watch.omni") { .init(omniApprovals: $0) }
            picker("Comms Replies", store.settings.commsApprovals, "watch.comms") { .init(commsApprovals: $0) }
            if let problem = store.problem {
                Text(problem).foregroundStyle(.red).accessibilityIdentifier("watch.problem")
            }
        } header: { Text("Approve on the Watch") } footer: {
            Text("“While I Wear It” needs the watch to feel a pulse. It can’t tell whose wrist it is on. Omni, Comms and the watch share these settings. The watch itself can only turn approvals off.")
        }
        .disabled(store.isSaving)
    }

    private func picker(_ title: String, _ value: WatchApprovals, _ id: String, _ patch: @escaping (WatchApprovals) -> WatchSettingsPatch) -> some View {
        Picker(title, selection: Binding(get: { value }, set: { v in change(patch(v)) })) {
            Text("Off").tag(WatchApprovals.off)
            Text("While I Wear It").tag(WatchApprovals.worn)
            Text("Always").tag(WatchApprovals.on)
        }
        .accessibilityIdentifier(id)
    }

    private func change(_ patch: WatchSettingsPatch) { Task { await store.change(patch) } }

    /// The nearest step, for a volume set elsewhere.
    static func step(_ v: Int) -> Int { volumes.map(\.0).min { abs($0 - v) < abs($1 - v) }! }
}

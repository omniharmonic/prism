import PrismModels
import PrismTransport

extension OmniClient {
    /// What Omni may do on the watch.
    public func watchSettings() async throws -> WatchSettings {
        let r: WatchSettingsResponse = try await transport.send(.get("\(Self.base)/watch"))
        return r.watch
    }

    /// Change it; the answer is what the server holds now.
    public func setWatchSettings(_ patch: WatchSettingsPatch) async throws -> WatchSettings {
        let r: WatchSettingsResponse = try await transport.send(.json("PUT", "\(Self.base)/watch", body: patch))
        return r.watch
    }
}

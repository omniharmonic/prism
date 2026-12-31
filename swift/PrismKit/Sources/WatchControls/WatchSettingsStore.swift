import Foundation
import Observation
import PrismModels
import PrismTransport

/// Settings → Watch, the same in Omni and in Comms. What is shown is what the server answered; a
/// change that fails goes back and says so. Letting the watch approve more asks for the owner first
/// (Face ID or the password), as sending a draft does.
@MainActor @Observable
public final class WatchSettingsStore {
    public enum Phase: Equatable, Sendable {
        case loading, loaded
        /// The server does not have these settings yet.
        case unsupported
        case failed(String)
    }

    public private(set) var phase: Phase = .loading
    public private(set) var settings = WatchSettings()
    /// A change is on its way: the controls wait for it.
    public private(set) var isSaving = false
    /// Why the last change did not happen.
    public private(set) var problem: String?

    @ObservationIgnored private let read: @Sendable () async throws -> WatchSettings
    @ObservationIgnored private let write: @Sendable (WatchSettingsPatch) async throws -> WatchSettings
    @ObservationIgnored private let confirm: @Sendable (String) async -> Bool
    @ObservationIgnored private let failed: @MainActor (any Error) -> Void

    /// `confirm`: is the owner here? Its text finishes "… is trying to". `failed` hears every error (a sign-out, for one).
    public init(read: @escaping @Sendable () async throws -> WatchSettings,
                write: @escaping @Sendable (WatchSettingsPatch) async throws -> WatchSettings,
                confirm: @escaping @Sendable (String) async -> Bool,
                failed: @escaping @MainActor (any Error) -> Void = { _ in }) {
        self.read = read; self.write = write; self.confirm = confirm; self.failed = failed
    }

    public func load() async {
        guard !isSaving else { return }
        do {
            let fresh = try await read()
            guard !isSaving else { return } // a change made meanwhile knows better
            settings = fresh
            phase = .loaded
        } catch is CancellationError {
        } catch {
            if Self.isMissing(error) { phase = .unsupported; return }
            failed(error)
            // Settings already on screen stay.
            if phase != .loaded { phase = .failed("Couldn’t read the watch settings.") }
        }
    }

    public func change(_ patch: WatchSettingsPatch) async {
        let before = settings, next = before.applying(patch)
        guard phase == .loaded, !isSaving, next != before else { return }
        isSaving = true
        problem = nil
        settings = next
        defer { isSaving = false }
        if next.omniApprovals > before.omniApprovals || next.commsApprovals > before.commsApprovals,
           await !confirm("let your watch approve drafts") {
            settings = before
            problem = "Nothing was changed: it wasn’t confirmed that it’s you."
            return
        }
        do {
            settings = try await write(patch)
        } catch {
            failed(error)
            // The answer may have been lost after the server saved it: show what it holds.
            if let now = try? await read() { settings = now } else { settings = before }
            problem = settings == next ? nil : "That change wasn’t saved. Try again."
        }
    }

    /// An older server: Comms' routes answer 404; Omni's fall through to the vault, which refuses or is not there.
    static func isMissing(_ error: any Error) -> Bool {
        guard let e = error as? PrismError else { return false }
        if case .decoding = e { return true }
        return e.httpStatus == 404 || e.httpStatus == 405 || e.serverCode == "vault_unreachable"
    }
}

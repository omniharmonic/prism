import Foundation
import LocalAuthentication
import Observation

/// A reusable, device-local privacy lock. It does not replace the server credential or
/// send confirmation. The system may use biometrics or the device password/passcode.
@MainActor @Observable
public final class AppLock {
    public private(set) var enabled: Bool
    public private(set) var locked: Bool
    public private(set) var busy = false
    public private(set) var message: String?
    /// The next time a locked app is in front, Face ID / Touch ID starts by itself
    /// (`unlockAutomatically()`). Armed at launch and whenever the app leaves the foreground
    /// (`lock()`); spent by the automatic attempt. A cancelled or failed prompt leaves it spent,
    /// so the prompt never loops: the Unlock button, or leaving and coming back, asks again.
    public private(set) var automaticPromptArmed: Bool
    private var generation: UInt64 = 0
    /// When the last authentication prompt closed. A `lock()` right after it is the prompt's own
    /// focus change (the Mac's Touch ID sheet), not the owner leaving: it must not re-arm.
    private var lastPromptEnded: ContinuousClock.Instant?
    public static let promptSettleTime: Duration = .milliseconds(1500)
    private let displayName: String
    private let preferenceKey: String
    private let authentication: (@MainActor (String) async -> Bool)?

    public init(preferenceKey: String, displayName: String = "App", authentication: (@MainActor (String) async -> Bool)? = nil) {
        self.displayName = displayName
        self.authentication = authentication
        self.preferenceKey = preferenceKey
        let saved = UserDefaults.standard.bool(forKey: preferenceKey)
        enabled = saved
        locked = saved
        automaticPromptArmed = saved
    }

    public var available: Bool {
        LAContext().canEvaluatePolicy(.deviceOwnerAuthentication, error: nil)
    }

    /// Called when the app leaves the foreground. Its content is covered before the next
    /// active scene, and external navigation remains queued until authentication succeeds.
    public func lock() {
        generation &+= 1
        guard enabled else { return }
        locked = true
        message = nil
        if let ended = lastPromptEnded, ContinuousClock.now - ended < Self.promptSettleTime { return }
        automaticPromptArmed = true
    }

    /// The locked app is in front: ask once, by itself, without waiting for the Unlock button.
    /// Does nothing unless armed (launch, or back from the background), so a cancelled prompt is
    /// not shown again until the owner taps Unlock or leaves the app and returns.
    public func unlockAutomatically() async {
        guard automaticPromptArmed, enabled, locked, !busy else { return }
        automaticPromptArmed = false
        await unlock()
    }

    public func unlock() async {
        guard enabled, locked else { return }
        let requestGeneration = generation
        if await authenticate(reason: "Unlock \(displayName) to see your conversations."), generation == requestGeneration { locked = false }
    }

    public func setEnabled(_ value: Bool) async {
        guard value != enabled else { return }
        let requestGeneration = generation
        guard await authenticate(reason: value ? "Turn on the \(displayName) privacy lock." : "Turn off the \(displayName) privacy lock."), generation == requestGeneration else { return }
        enabled = value
        locked = false
        UserDefaults.standard.set(value, forKey: preferenceKey)
    }

    private func authenticate(reason: String) async -> Bool {
        guard !busy else { return false }
        busy = true
        message = nil
        defer { busy = false; lastPromptEnded = ContinuousClock.now }
        if let authentication {
            let accepted = await authentication(reason)
            if !accepted { message = "Authentication was not completed. Try again when you're ready." }
            return accepted
        }
        let context = LAContext()
        context.localizedCancelTitle = "Cancel"
        guard context.canEvaluatePolicy(.deviceOwnerAuthentication, error: nil) else {
            message = "Set up a device passcode or password to use the privacy lock."
            return false
        }
        do { return try await context.evaluatePolicy(.deviceOwnerAuthentication, localizedReason: reason) }
        catch {
            message = "Authentication was not completed. Try again when you're ready."
            return false
        }
    }
}

import Foundation

/// When a draft may be approved on the watch.
public enum WatchApprovals: String, Codable, Sendable, CaseIterable, Comparable {
    case off
    /// Only while the watch feels a pulse.
    case worn
    case on

    /// How much it allows: `off` < `worn` < `on`.
    public static func < (a: WatchApprovals, b: WatchApprovals) -> Bool { allCases.firstIndex(of: a)! < allCases.firstIndex(of: b)! }
}

/// What Omni may do on the watch (`GET /api/omni/watch`, `GET /api/comms/watch`): one record on the
/// server, read and changed by Omni, Comms and the watch app.
public struct WatchSettings: Codable, Sendable, Equatable {
    public var speak: Bool
    /// 10–100.
    public var volume: Int
    /// Emails, posts and other drafts Omni makes.
    public var omniApprovals: WatchApprovals
    /// Replies Omni drafts in a Comms conversation.
    public var commsApprovals: WatchApprovals

    public init(speak: Bool = false, volume: Int = 70, omniApprovals: WatchApprovals = .off, commsApprovals: WatchApprovals = .off) {
        self.speak = speak; self.volume = volume; self.omniApprovals = omniApprovals; self.commsApprovals = commsApprovals
    }

    public func applying(_ p: WatchSettingsPatch) -> WatchSettings {
        WatchSettings(speak: p.speak ?? speak, volume: p.volume ?? volume,
                      omniApprovals: p.omniApprovals ?? omniApprovals, commsApprovals: p.commsApprovals ?? commsApprovals)
    }
}

/// Only what changed is sent, so a screen left open never undoes a choice made on another device.
public struct WatchSettingsPatch: Codable, Sendable, Equatable {
    public var speak: Bool?
    public var volume: Int?
    public var omniApprovals: WatchApprovals?
    public var commsApprovals: WatchApprovals?

    public init(speak: Bool? = nil, volume: Int? = nil, omniApprovals: WatchApprovals? = nil, commsApprovals: WatchApprovals? = nil) {
        self.speak = speak; self.volume = volume; self.omniApprovals = omniApprovals; self.commsApprovals = commsApprovals
    }
}

/// The body of both answers.
public struct WatchSettingsResponse: Codable, Sendable {
    public let watch: WatchSettings
    public init(watch: WatchSettings) { self.watch = watch }
}

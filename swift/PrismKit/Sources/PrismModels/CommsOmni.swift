import Foundation

// Omni in Comms (Phase 4, PRD §5.7, DECISIONS D9). Wire shapes of
//   GET  /api/comms/threads/:id/omni
//   POST /api/comms/threads/:id/assist | /catch-up
// A draft is an Omni ``Approval`` of kind `message` whose payload is
// `{commsThreadId, roomId, body}`; Approve & Send / Refine / Discard go through the Omni approval
// routes (``OmniClient/decide(shown:_:feedback:idempotencyKey:)``).

/// `capabilities.omni`: Omni in Comms is switched on (nil from an older server = off).
public struct CommsOmniCapabilities: Codable, Hashable, Sendable {
    public var enabled: Bool
    public init(enabled: Bool) { self.enabled = enabled }
    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        enabled = (try? c.decodeIfPresent(Bool.self, forKey: .enabled)) ?? false
    }
}

/// What the last Omni turn of a conversation was for.
public enum CommsOmniTurnKind: String, Codable, Hashable, Sendable {
    case draft
    case catchUp = "catch-up"
}

public struct CommsOmniTurn: Codable, Hashable, Sendable {
    public var id: String
    public var kind: CommsOmniTurnKind
    /// `running` · `done` · `error` · `cancelled` · `interrupted`.
    public var status: String
    public var startedAt: Date?
    public var endedAt: Date?
    public var errorCode: String?

    public init(id: String, kind: CommsOmniTurnKind, status: String, startedAt: Date? = nil, endedAt: Date? = nil, errorCode: String? = nil) {
        self.id = id
        self.kind = kind
        self.status = status
        self.startedAt = startedAt
        self.endedAt = endedAt
        self.errorCode = errorCode
    }
    public var isRunning: Bool { status == "running" }
    public var failed: Bool { status == "error" || status == "interrupted" }
}

/// One picture or video Omni made, as the server shows it to a client that sent
/// `X-Comms-Features: omni-media`. `token` is an opaque, device-bound handle for
/// `GET /api/comms/media/<token>` (never a vault id or a path).
public struct CommsMedia: Codable, Hashable, Sendable {
    /// `image` or `video`.
    public var kind: String
    public var token: String
    public var mime: String
    public var w: Int?
    public var h: Int?
    public var durationMs: Int?
    public var size: Int
    public var title: String?

    public init(kind: String, token: String, mime: String, w: Int? = nil, h: Int? = nil, durationMs: Int? = nil, size: Int, title: String? = nil) {
        self.kind = kind
        self.token = token
        self.mime = mime
        self.w = w
        self.h = h
        self.durationMs = durationMs
        self.size = size
        self.title = title
    }

    public var isVideo: Bool { kind == "video" }
}

/// Decodes one element or yields nil, so a bad media entry is dropped and never fails the listing.
private struct LenientMedia: Decodable {
    let value: CommsMedia?
    init(from decoder: any Decoder) throws { value = try? CommsMedia(from: decoder) }
}

/// Omni's private answer to the owner (never a message in the chat).
public struct CommsOmniReply: Codable, Hashable, Sendable {
    public var text: String
    public var at: Date?
    /// Pictures and videos Omni put in its note (empty from an older server or without the feature header).
    public var media: [CommsMedia]
    public init(text: String, at: Date? = nil, media: [CommsMedia] = []) {
        self.text = text
        self.at = at
        self.media = media
    }

    private enum CodingKeys: String, CodingKey { case text, at, media }
    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        text = try c.decode(String.self, forKey: .text)
        at = try? c.decodeIfPresent(Date.self, forKey: .at)
        media = ((try? c.decodeIfPresent([LenientMedia].self, forKey: .media)) ?? []).compactMap(\.value)
    }
}

/// `GET /threads/:id/omni`.
public struct CommsOmniState: Codable, Sendable, Equatable {
    public var enabled: Bool
    /// An Omni turn is running for this conversation ("Omni is drafting…").
    public var drafting: Bool
    public var turn: CommsOmniTurn?
    public var reply: CommsOmniReply?
    /// Pending drafts and those decided in the last day, newest first.
    public var drafts: [Approval]
    /// The picture or video of each media draft, keyed by approval id (empty from an older server).
    public var media: [String: CommsMedia]

    public init(enabled: Bool = true, drafting: Bool = false, turn: CommsOmniTurn? = nil, reply: CommsOmniReply? = nil, drafts: [Approval] = [], media: [String: CommsMedia] = [:]) {
        self.enabled = enabled
        self.drafting = drafting
        self.turn = turn
        self.reply = reply
        self.drafts = drafts
        self.media = media
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        enabled = (try? c.decodeIfPresent(Bool.self, forKey: .enabled)) ?? false
        drafting = (try? c.decodeIfPresent(Bool.self, forKey: .drafting)) ?? false
        turn = try? c.decodeIfPresent(CommsOmniTurn.self, forKey: .turn)
        reply = try? c.decodeIfPresent(CommsOmniReply.self, forKey: .reply)
        // A draft this client cannot read is left out (never shown half-understood).
        drafts = ((try? c.decodeIfPresent([LenientApproval].self, forKey: .drafts)) ?? []).compactMap(\.value)
        media = ((try? c.decodeIfPresent([String: LenientMedia].self, forKey: .media)) ?? [:]).compactMapValues(\.value)
    }

    /// The drafts still waiting for the owner.
    public var pendingDrafts: [Approval] { drafts.filter(\.isPending) }
}

private struct LenientApproval: Decodable {
    let value: Approval?
    init(from decoder: any Decoder) throws { value = try? Approval(from: decoder) }
}

/// `202 {omniThreadId, turnId, kind}` from `/assist` and `/catch-up`.
public struct CommsOmniStart: Codable, Hashable, Sendable {
    public var omniThreadId: String
    public var turnId: String
    public var kind: CommsOmniTurnKind
    public init(omniThreadId: String, turnId: String, kind: CommsOmniTurnKind) {
        self.omniThreadId = omniThreadId
        self.turnId = turnId
        self.kind = kind
    }
}

/// A Comms reply draft's fields, read from an Omni approval (nil when it is not one).
public struct CommsDraft: Hashable, Sendable {
    public var threadID: String
    /// The text; `""` for a picture-only draft (the payload has no `body` key).
    public var body: String
    /// The draft carries a picture or video (`payload.media`); its view is in ``CommsOmniState/media``.
    public var hasMedia: Bool
    /// A Telegram forum draft: the topic it is bound to (`commsTopicTitle`, set by the server).
    public var topic: String?

    public init(threadID: String, body: String, topic: String? = nil, hasMedia: Bool = false) {
        self.threadID = threadID
        self.body = body
        self.topic = topic
        self.hasMedia = hasMedia
    }

    public init?(_ approval: Approval) {
        guard approval.kind == .message,
              let t = approval.payload["commsThreadId"]?.stringValue, !t.isEmpty else { return nil }
        let media = approval.payload["media"]?.objectValue != nil
        let text = approval.payload["body"]?.stringValue
        // A text draft needs a body; a picture draft may have none.
        guard text != nil || media else { return nil }
        threadID = t
        body = text ?? ""
        hasMedia = media
        topic = approval.payload["commsTopicTitle"]?.stringValue
    }
}

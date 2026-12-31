import Foundation

// Codable models for every `/api/omni/*` route docs/omni-module.md documents as BUILT.
// Decode with `PrismJSON.decoder()` (ISO-8601 dates with fractional seconds).
//
// Open string sets (states, statuses, kinds, ops) are `RawRepresentable` structs, not
// enums, so a value a newer server adds decodes instead of failing the whole response.

/// `GET /api/omni/version`.
public struct OmniVersion: Codable, Sendable, Equatable {
    public let api: Int
    public let minClient: String
}

public struct ThreadState: RawRepresentable, Codable, Hashable, Sendable {
    public let rawValue: String
    public init(rawValue: String) { self.rawValue = rawValue }
    public static let working = ThreadState(rawValue: "working")
    public static let needsYou = ThreadState(rawValue: "needs-you")
    public static let waiting = ThreadState(rawValue: "waiting")
    /// Conversation history with no authoritative runtime/dependency evidence.
    public static let conversation = ThreadState(rawValue: "conversation")
    public static let scheduled = ThreadState(rawValue: "scheduled")
    public static let done = ThreadState(rawValue: "done")
    public static let allKnown: [ThreadState] = [.working, .needsYou, .waiting, .scheduled, .done]
}

/// A thread = a Hermes session (`id` is the session id) + the gateway's app-side metadata.
public struct OmniThread: Codable, Sendable, Equatable, Identifiable {
    public let id: String
    public var title: String?
    /// Derived by the server: a running turn → `working`; a pending approval → `needs-you`.
    public var state: ThreadState
    public var objective: String?
    public var taskNoteId: String?
    public var lastActivityAt: Date?
    public var unread: Int
    public var pinned: Bool
    public var archived: Bool
    public var nextCheckAt: Date?
    public var waitingOn: String?
    public var model: String?
    public var preview: String?
    public var messageCount: Int?
    public var running: Bool
    /// The newest persisted stream event (`?after=` cursor).
    public var lastSeq: Int
    /// `text | voice | nudge | prism | hermes` (a session started outside Omni).
    public var source: String?
    /// The agent no longer has this conversation: only the server's own row is left, so it
    /// cannot be opened. Show it as "no longer available" and offer to remove it
    /// (`updateThread(id, ThreadPatch(archived: true))`). False on a server that predates the flag.
    public var gone: Bool
    /// The model chosen for THIS conversation in the app (sent on each turn); nil = the agent's
    /// default. Nil from a server that predates the picker.
    public var modelChoice: ModelChoice?
    /// On Auto: where its last turn went. Nil before the first turn, off Auto, and from an older server.
    public var autoDecision: ModelChoice?
    /// May every AI here read this conversation? Nil from a server that does not keep private chats apart.
    public var privacy: ChatPrivacy?
    /// How hard its model thinks, and its faster mode.
    public var effort: String?
    public var fast: Bool
    public var tuning: ModelTuning {
        get { ModelTuning(effort: effort, fast: fast) }
        set { effort = newValue.effort; fast = newValue.fast }
    }
    /// Its last answer went without private notes the question was about: the model that may see them.
    public var offer: PrivateOffer?
    /// The last message was refused by its model's provider: the model to send it to instead.
    public var retry: PrivateOffer?

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = try c.decode(String.self, forKey: .id)
        title = try c.decodeIfPresent(String.self, forKey: .title)
        state = try c.decodeIfPresent(ThreadState.self, forKey: .state) ?? .waiting
        objective = try c.decodeIfPresent(String.self, forKey: .objective)
        taskNoteId = try c.decodeIfPresent(String.self, forKey: .taskNoteId)
        lastActivityAt = try c.decodeIfPresent(Date.self, forKey: .lastActivityAt)
        unread = try c.decodeIfPresent(Int.self, forKey: .unread) ?? 0
        pinned = try c.decodeIfPresent(Bool.self, forKey: .pinned) ?? false
        archived = try c.decodeIfPresent(Bool.self, forKey: .archived) ?? false
        nextCheckAt = try c.decodeIfPresent(Date.self, forKey: .nextCheckAt)
        waitingOn = try c.decodeIfPresent(String.self, forKey: .waitingOn)
        model = try c.decodeIfPresent(String.self, forKey: .model)
        preview = try c.decodeIfPresent(String.self, forKey: .preview)
        messageCount = try c.decodeIfPresent(Int.self, forKey: .messageCount)
        running = try c.decodeIfPresent(Bool.self, forKey: .running) ?? false
        lastSeq = try c.decodeIfPresent(Int.self, forKey: .lastSeq) ?? 0
        source = try c.decodeIfPresent(String.self, forKey: .source)
        gone = try c.decodeIfPresent(Bool.self, forKey: .gone) ?? false
        modelChoice = try c.decodeIfPresent(ModelChoice.self, forKey: .modelChoice)
        // Only for show: whatever a server puts here must never keep a conversation from opening.
        autoDecision = try? c.decodeIfPresent(ModelChoice.self, forKey: .autoDecision)
        privacy = try? c.decodeIfPresent(ChatPrivacy.self, forKey: .privacy)
        offer = try? c.decodeIfPresent(PrivateOffer.self, forKey: .offer)
        retry = try? c.decodeIfPresent(PrivateOffer.self, forKey: .retry)
        effort = try c.decodeIfPresent(String.self, forKey: .effort)
        fast = try c.decodeIfPresent(Bool.self, forKey: .fast) ?? false
    }
}

/// How a conversation's model works on an answer. Nil / false = the agent's own setting.
public struct ModelTuning: Sendable, Equatable {
    public var effort: String?
    /// The provider's faster, dearer mode.
    public var fast: Bool
    public init(effort: String? = nil, fast: Bool = false) { self.effort = effort; self.fast = fast }

    /// The levels the app offers, least first. The agent fits one a model lacks to the nearest it has.
    public static let levels = ["none", "low", "medium", "high", "xhigh", "max"]
    public static func name(_ level: String) -> String {
        switch level {
        case "none": "Off"
        case "xhigh": "Extra High"
        default: level.prefix(1).uppercased() + level.dropFirst()
        }
    }
}

/// `GET /api/omni/models/catalog`: a provider the agent is signed in to, with all its models.
public struct ModelCatalogProvider: Decodable, Sendable, Equatable, Identifiable {
    public let provider: String
    public let name: String
    public let models: [ModelCatalogEntry]
    public var id: String { provider }
    public init(provider: String, name: String, models: [ModelCatalogEntry]) { self.provider = provider; self.name = name; self.models = models }
}
public struct ModelCatalogEntry: Decodable, Sendable, Equatable, Identifiable {
    public let model: String
    /// Omni offers it.
    public let offered: Bool
    /// Auto needs it: it cannot be turned off.
    public let inUse: Bool
    public var id: String { model }
    public init(model: String, offered: Bool, inUse: Bool = false) { self.model = model; self.offered = offered; self.inUse = inUse }
}

/// `private`: something in it is not for every AI. `unsorted`: from before anyone looked, so kept back the same way.
public enum ChatPrivacy: String, Codable, Sendable { case open, `private`, unsorted }

/// Another model for the last message. `POST /threads/:id/ask-private` (or `/retry`) takes it: `turnId` = the turn it is shown under.
public struct PrivateOffer: Codable, Sendable, Equatable {
    public let turnId: String
    public let provider: String
    public let model: String
    /// What a button calls it: "Qwen" for "local/qwen4-35b-a3b-q4km", "GPT" for "gpt-5.6".
    public var shortName: String {
        let name = model.split(separator: "/").last.map(String.init) ?? model
        let word = String(name.prefix { $0.isLetter })
        return word.count < 2 ? name : word.count <= 3 ? word.uppercased() : word.prefix(1).uppercased() + word.dropFirst()
    }
}

/// One model for one conversation: the agent's provider slug and its model id.
public struct ModelChoice: Codable, Sendable, Hashable {
    public let provider: String
    public let model: String

    public init(provider: String, model: String) {
        self.provider = provider
        self.model = model
    }
}

/// `GET /api/omni/models`: the models a conversation may be switched to (the server's allowlist).
public struct ModelMenu: Decodable, Sendable, Equatable {
    /// False = the server offers no picker (no allowlist configured).
    public let enabled: Bool
    public let models: [ModelMenuEntry]
    /// What a conversation with no choice uses, when the agent says.
    public let hermesDefault: ModelChoice?
    /// Can the default model read an attached picture? Nil: the server did not say (an older
    /// server, or the agent names no default) — then attaching is not refused in the app.
    public let hermesDefaultVision: Bool?
    /// The server can change the agent's default model (`PUT /api/omni/models/default`).
    /// False from a server that cannot, and from one older than the setting.
    public let defaultEditable: Bool
    /// Why the default cannot be changed here, when the server says: `hermes_route_missing`
    /// (the agent lacks the route), `hermes_unreachable`.
    public let defaultReadOnlyReason: String?
    /// "Start new chats on Auto": what a conversation without a choice of its own gets. Nil when the
    /// server has no Auto, or is older than the setting.
    public var newChatsOnAuto: Bool?

    /// What "Default" means for a NEW conversation: Auto when new chats start on it, else the agent's default.
    public var chatDefault: ModelChoice? { newChatsOnAuto == true ? autoEntry?.choice ?? ModelChoice(provider: "auto", model: "Auto") : hermesDefault }
    /// Can that model read an attached picture? Nil: not said.
    public var chatDefaultVision: Bool? { newChatsOnAuto == true ? autoEntry?.vision : hermesDefaultVision }
    private var autoEntry: ModelMenuEntry? { models.first { $0.provider == "auto" } }
    /// The server lets the owner choose which models are offered (an older one does not say `reasoning`).
    public var hasCatalog: Bool { models.contains { $0.reasoning != nil } }
    /// The models by provider, each where its first model stands; Auto is none of them.
    public var groups: [ModelMenuGroup] {
        var out: [ModelMenuGroup] = []
        for m in models where m.provider != "auto" {
            if let i = out.firstIndex(where: { $0.id == m.provider }) { out[i].models.append(m) } else { out.append(ModelMenuGroup(id: m.provider, name: m.providerName, models: [m])) }
        }
        return out
    }

    public init(enabled: Bool, models: [ModelMenuEntry], hermesDefault: ModelChoice?, hermesDefaultVision: Bool? = nil,
                defaultEditable: Bool = false, defaultReadOnlyReason: String? = nil, newChatsOnAuto: Bool? = nil) {
        self.enabled = enabled
        self.models = models
        self.hermesDefault = hermesDefault
        self.hermesDefaultVision = hermesDefaultVision
        self.defaultEditable = defaultEditable
        self.defaultReadOnlyReason = defaultReadOnlyReason
        self.newChatsOnAuto = newChatsOnAuto
    }

    private enum CodingKeys: String, CodingKey { case enabled, models, hermesDefault, hermesDefaultVision, defaultEditable, defaultReadOnlyReason, newChatsOnAuto }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        enabled = try c.decode(Bool.self, forKey: .enabled)
        models = try c.decode([ModelMenuEntry].self, forKey: .models)
        hermesDefault = try c.decodeIfPresent(ModelChoice.self, forKey: .hermesDefault)
        hermesDefaultVision = try c.decodeIfPresent(Bool.self, forKey: .hermesDefaultVision)
        defaultEditable = try c.decodeIfPresent(Bool.self, forKey: .defaultEditable) ?? false
        defaultReadOnlyReason = try c.decodeIfPresent(String.self, forKey: .defaultReadOnlyReason)
        newChatsOnAuto = try c.decodeIfPresent(Bool.self, forKey: .newChatsOnAuto)
    }
}

/// `PUT /api/omni/models/default`: the agent's default model after a change, as the agent
/// itself reports it.
public struct DefaultModelChange: Decodable, Sendable, Equatable {
    /// False = it already was the default; nothing was changed.
    public let changed: Bool
    public let hermesDefault: ModelChoice
    /// The menu again, with the new default marked.
    public let models: [ModelMenuEntry]

    public init(changed: Bool, hermesDefault: ModelChoice, models: [ModelMenuEntry]) {
        self.changed = changed
        self.hermesDefault = hermesDefault
        self.models = models
    }
}

public struct ModelMenuGroup: Sendable, Equatable, Identifiable {
    public let id: String
    public let name: String
    public var models: [ModelMenuEntry]
}

public struct ModelMenuEntry: Decodable, Sendable, Equatable, Identifiable {
    public let provider: String
    public let providerName: String
    public let model: String
    /// The agent can reach it now (provider signed in, model listed). Show the rest greyed out.
    public let available: Bool
    public let isHermesDefault: Bool
    /// Why it is not available, when the server says: `provider_not_signed_in`,
    /// `model_not_listed` or `provider_unknown`. Absent on an available entry and from older servers.
    public let reason: String?
    /// Can read an attached picture. Nil from an older server (then attaching is not refused in the app).
    public let vision: Bool?
    /// It can be told how hard to think; it has a faster mode. Nil from an older server.
    public let reasoning: Bool?
    public let fast: Bool?

    public init(provider: String, providerName: String, model: String, available: Bool, isHermesDefault: Bool, reason: String? = nil, vision: Bool? = nil, reasoning: Bool? = nil, fast: Bool? = nil) {
        self.reasoning = reasoning
        self.fast = fast
        self.vision = vision
        self.provider = provider
        self.providerName = providerName
        self.model = model
        self.available = available
        self.isHermesDefault = isHermesDefault
        self.reason = reason
    }

    public var choice: ModelChoice { ModelChoice(provider: provider, model: model) }
    public var id: String { "\(provider):\(model)" }
    /// "claude-opus-5-5 · Anthropic".
    public var displayName: String { "\(model) · \(providerName)" }
}

/// `GET /api/omni/threads`.
public struct ThreadList: Decodable, Sendable, Equatable {
    public let threads: [OmniThread]
    /// Pagination cursor; always nil today.
    public let next: String?
    /// `ok`, or `unavailable` when Hermes is down and only local rows are listed.
    public let hermes: String
    public var hermesAvailable: Bool { hermes == "ok" }
}

public struct MessageRole: RawRepresentable, Codable, Hashable, Sendable {
    public let rawValue: String
    public init(rawValue: String) { self.rawValue = rawValue }
    public static let user = MessageRole(rawValue: "user")
    public static let assistant = MessageRole(rawValue: "assistant")
    public static let tool = MessageRole(rawValue: "tool")
    /// Something the agent was told on its own (a background job reporting back): never the
    /// owner's words. Older servers never send it; older apps draw it as agent text.
    public static let notice = MessageRole(rawValue: "notice")
}

/// One Hermes message. Tool rows carry only the tool's name — a tool's raw output is
/// never forwarded.
public struct OmniMessage: Decodable, Sendable, Equatable {
    /// Hermes' id (a string or a number on the wire), as text.
    public let id: String?
    public let role: MessageRole
    public let text: String?
    public let toolName: String?
    public let at: Date?
    /// Pictures the owner sent with this message (empty for every other row and from older servers).
    public let attachments: [OmniUpload]

    enum CodingKeys: String, CodingKey { case id, role, text, toolName, at, attachments }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        if let s = try? c.decodeIfPresent(String.self, forKey: .id) {
            id = s
        } else if let n = try? c.decodeIfPresent(Int64.self, forKey: .id) {
            id = String(n)
        } else {
            id = nil
        }
        role = try c.decode(MessageRole.self, forKey: .role)
        text = try c.decodeIfPresent(String.self, forKey: .text)
        toolName = try c.decodeIfPresent(String.self, forKey: .toolName)
        at = try? c.decodeIfPresent(Date.self, forKey: .at)
        attachments = (try? c.decodeIfPresent([OmniUpload].self, forKey: .attachments)) ?? []
    }
}

/// A picture or a document attached to a message: `POST /api/omni/uploads` answers one, and a stored user
/// message lists its own. The file is read with `OmniClient.upload(id:)`.
public struct OmniUpload: Decodable, Sendable, Equatable, Identifiable {
    /// `u_` + 22 characters.
    public let id: String
    /// The file's name as sent (sanitised by the server). Nil when the server no longer knows it.
    public let name: String?
    public let mime: String?
    public let size: Int?
    /// `image` (the model sees it) or `file` (a document the agent reads from disk).
    public let kind: String
    public var isImage: Bool { kind == "image" }
    /// Its file is gone (kept 30 days after it was sent): show "attachment expired".
    public let expired: Bool

    enum CodingKeys: String, CodingKey { case id, name, mime, size, kind, expired }

    public init(id: String, name: String? = nil, mime: String? = nil, size: Int? = nil, kind: String = "image", expired: Bool = false) {
        self.id = id
        self.name = name
        self.mime = mime
        self.size = size
        self.kind = kind
        self.expired = expired
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = try c.decode(String.self, forKey: .id)
        name = try c.decodeIfPresent(String.self, forKey: .name)
        mime = try c.decodeIfPresent(String.self, forKey: .mime)
        size = try c.decodeIfPresent(Int.self, forKey: .size)
        kind = try c.decodeIfPresent(String.self, forKey: .kind) ?? "image"
        expired = try c.decodeIfPresent(Bool.self, forKey: .expired) ?? false
    }
}

/// `GET /api/omni/threads/:id` (reading it clears `unread`).
public struct ThreadDetail: Decodable, Sendable, Equatable {
    public let thread: OmniThread
    /// Newest 200.
    public let messages: [OmniMessage]
    /// Newest first.
    public let cards: [RecordCard]
    public let approvals: [Approval]
    /// Attach to it with the thread stream when non-nil.
    public let activeTurnId: String?
    /// Item cards whose thread this is (latest state each).
    public let itemCards: [OmniCard]

    public init(thread: OmniThread, messages: [OmniMessage], cards: [RecordCard], approvals: [Approval], activeTurnId: String?, itemCards: [OmniCard] = []) {
        self.thread = thread
        self.messages = messages
        self.cards = cards
        self.approvals = approvals
        self.activeTurnId = activeTurnId
        self.itemCards = itemCards
    }

    enum CodingKeys: String, CodingKey { case thread, messages, cards, approvals, activeTurnId, itemCards }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        thread = try c.decode(OmniThread.self, forKey: .thread)
        messages = try c.decode([OmniMessage].self, forKey: .messages)
        cards = try c.decode([RecordCard].self, forKey: .cards)
        approvals = try c.decode([Approval].self, forKey: .approvals)
        activeTurnId = try c.decodeIfPresent(String.self, forKey: .activeTurnId)
        itemCards = try OmniCard.decodeSkippingBad(from: c, forKey: .itemCards)
    }
}

/// `POST /api/omni/threads` body.
public struct NewThread: Encodable, Sendable, Equatable {
    public var prompt: String
    public var title: String?
    public var objective: String?
    public var taskNoteId: String?
    /// Up to 20 Prism note ids the agent should read.
    public var noteIds: [String]?
    /// `text | voice | nudge | prism` (the server defaults to `text`).
    public var source: String?
    /// A voice turn: the server adds its spoken-reply guide. Nil (omitted) for typed ones.
    public var spoken: Bool?
    /// Up to four uploads (`OmniUpload.id`) sent with the first message. Nil (omitted) for none.
    public var attachmentIds: [String]?
    /// The model this conversation starts on (its first turn runs on it): the provider and the model
    /// of one available entry of ``ModelMenu``, both or neither. Nil (omitted) = the agent's default.
    /// Refused like a choice made in a conversation: `model_unavailable` (409), `model_not_allowed`
    /// (400), `model_choice_off` (409).
    public var modelProvider: String?
    public var model: String?
    /// How hard that model thinks, and its faster mode. Nil (omitted) = the agent's own setting.
    public var effort: String?
    public var fast: Bool?

    public init(prompt: String, title: String? = nil, objective: String? = nil, taskNoteId: String? = nil, noteIds: [String]? = nil, source: String? = nil, spoken: Bool? = nil, attachmentIds: [String]? = nil, startOn: ModelChoice? = nil, tuning: ModelTuning = ModelTuning()) {
        self.effort = tuning.effort
        self.fast = tuning.fast ? true : nil
        self.attachmentIds = attachmentIds
        self.modelProvider = startOn?.provider
        self.model = startOn?.model
        self.prompt = prompt
        self.title = title
        self.objective = objective
        self.taskNoteId = taskNoteId
        self.noteIds = noteIds
        self.source = source
        self.spoken = spoken
    }
}

public struct CreatedThread: Decodable, Sendable, Equatable {
    public let thread: OmniThread
    public let turnId: String?
}

/// `PATCH /api/omni/threads/:id` body: only the fields you set are sent (unknown keys → 400).
public struct ThreadPatch: Encodable, Sendable, Equatable {
    public var title: String?
    public var pinned: Bool?
    public var archived: Bool?
    public var state: ThreadState?
    /// `false` marks read; `true` marks unread.
    public var unread: Bool?

    public init(title: String? = nil, pinned: Bool? = nil, archived: Bool? = nil, state: ThreadState? = nil, unread: Bool? = nil) {
        self.title = title
        self.pinned = pinned
        self.archived = archived
        self.state = state
        self.unread = unread
    }
}

// MARK: - Record cards

public struct CardOp: RawRepresentable, Codable, Hashable, Sendable {
    public let rawValue: String
    public init(rawValue: String) { self.rawValue = rawValue }
    public static let created = CardOp(rawValue: "created")
    public static let updated = CardOp(rawValue: "updated")
    public static let deleted = CardOp(rawValue: "deleted")
    public static let commented = CardOp(rawValue: "commented")
    public static let suggested = CardOp(rawValue: "suggested")
}

/// A record the agent changed; tapping it opens the note in Prism.
public struct RecordCard: Codable, Sendable, Equatable {
    public struct Writer: Codable, Sendable, Equatable {
        /// `agent` (a Prism MCP write) or `external`; treat anything else as `external`.
        public let kind: String
        public let label: String?
        public var isAgent: Bool { kind == "agent" }
    }
    public struct Links: Codable, Sendable, Equatable {
        /// `https://<prism-origin>/page/<id>` (a universal link).
        public let prism: String?
        /// `prism://page/<id>`.
        public let prismApp: String?
        /// `omni://record/<id>`.
        public let omni: String?
    }
    public struct BodyDelta: Codable, Sendable, Equatable {
        public let chars: Int?
    }

    public let kind: String
    public let noteId: String
    public let op: CardOp
    /// Prism's `inferContentType`.
    public let type: String?
    public let title: String?
    public let path: String?
    public let tags: [String]?
    public let icon: String?
    public let summary: String?
    public let changedKeys: [String]?
    public let bodyDelta: BodyDelta?
    public let writer: Writer?
    /// The vault's own timestamp text (not always ISO-8601).
    public let updatedAt: String?
    public let threadId: String?
    public let links: Links?
    public let `private`: Bool?
}

// MARK: - Approvals

public struct ApprovalKind: RawRepresentable, Codable, Hashable, Sendable {
    public let rawValue: String
    public init(rawValue: String) { self.rawValue = rawValue }
    public static let email = ApprovalKind(rawValue: "email")
    public static let emailReply = ApprovalKind(rawValue: "email-reply")
    public static let message = ApprovalKind(rawValue: "message")
    public static let calendarRSVP = ApprovalKind(rawValue: "calendar-rsvp")
    public static let calendarInvite = ApprovalKind(rawValue: "calendar-invite")
    public static let tweet = ApprovalKind(rawValue: "tweet")
    public static let walletProposal = ApprovalKind(rawValue: "wallet-proposal")
    /// An outward step with no draft kind of its own (a booking page's Confirm, a web form, a
    /// sign-up). Payload `{title, reaches, url?, steps, grants?, permissions?}`. "Send" means
    /// "Approve": a new turn does exactly `steps`, with the named `permissions`, whenever he
    /// approves it before it expires.
    public static let action = ApprovalKind(rawValue: "action")
    /// Not a draft to send: one tool call of a running turn that Hermes paused for the person
    /// (a shell command that would reach the network, a write outside the workspace, a
    /// scheduled job…). "Send" on it means "Approve once"; the turn then runs exactly it.
    public static let command = ApprovalKind(rawValue: "command")
    /// Not a draft either: a NEW device asked to sign in as the owner while he already has a
    /// signed-in device. Payload `{clientId, label, redirectUri, requestedAt, matchCode?,
    /// ipHint?, userAgentHint?}` — `label` is the name the new device gave ITSELF (a claim, not
    /// a fact); `matchCode` ("482 913") is also shown on the sign-in page, and the owner
    /// approves only if the two match; `ipHint` is "this Mac or the local network" unless the
    /// request came through the tunnel. "Send" on it means "Approve this sign-in"; "cancel"
    /// denies it. Never editable. The payload stays generic JSON, so a missing or unknown key
    /// never breaks decoding.
    public static let deviceSignIn = ApprovalKind(rawValue: "device-sign-in")
}

/// `pending → approved (claimed) → sent | failed | unknown`, or `expired`, `cancelled`,
/// `revised`. `unknown` = the executor may have acted — check before sending again.
public struct ApprovalStatus: RawRepresentable, Codable, Hashable, Sendable {
    public let rawValue: String
    public init(rawValue: String) { self.rawValue = rawValue }
    public static let pending = ApprovalStatus(rawValue: "pending")
    public static let approved = ApprovalStatus(rawValue: "approved")
    public static let sent = ApprovalStatus(rawValue: "sent")
    public static let failed = ApprovalStatus(rawValue: "failed")
    public static let unknown = ApprovalStatus(rawValue: "unknown")
    public static let expired = ApprovalStatus(rawValue: "expired")
    public static let cancelled = ApprovalStatus(rawValue: "cancelled")
    public static let revised = ApprovalStatus(rawValue: "revised")
}

/// A proposed outward action. The payload is the FULL draft: show it untruncated.
public struct Approval: Codable, Sendable, Equatable, Identifiable {
    public struct Executor: Codable, Sendable, Equatable {
        public let name: String
        /// An executor is wired for this kind.
        public let available: Bool
        /// …and switched on. `send` is refused (`executor_disabled`) while false.
        public let enabled: Bool
        public var canSend: Bool { available && enabled }
    }

    public let id: String
    public let threadId: String?
    public let kind: ApprovalKind
    /// Per kind — email `{to, cc?, subject, body}`; email-reply `{noteId, expectTo, cc?,
    /// body}`; message `{roomId, body}` (a Comms reply draft adds `commsThreadId`, see CommsOmni.swift); calendar-invite `{title, start, end, attendees?,
    /// location?, description?}`; tweet `{text}`; wallet-proposal `{to, amount, token?,
    /// chain, purpose}`; action `{title, reaches, url?, steps, grants?, permissions?}`; command `{tool, command?, cwd?, input?, reason, rule, title?, origin?}`;
    /// device-sign-in `{clientId, label, redirectUri, requestedAt, ipHint?, userAgentHint?}`.
    public let payload: JSONValue
    /// The server's digest of `{kind, payload}`; echoed back on a decision.
    public let digest: String
    public let summary: String?
    public let status: ApprovalStatus
    public let createdAt: Date?
    public let expiresAt: Date?
    public let decidedAt: Date?
    /// How it was decided: `session` / `device` (the person), or — for a `command` the
    /// gateway closed itself — `turn-ended` / `withdrawn`.
    public let decidedVia: String?
    /// The executor's outcome (`error`, `messageId`, …) once decided.
    public let result: JSONValue?
    public let supersededBy: String?
    public let revises: String?
    public let executor: Executor?
    /// Lowercased addresses on the item this draft answers (the email a reply answers, or the
    /// source item of the card it came from). Nil when the server does not know. The app marks
    /// any draft recipient not in this list "New recipient".
    public let originalRecipients: [String]?
    /// A `message` draft's room by name ("Sam on WhatsApp"), when the server knows it. Display
    /// only: the payload (and its digest) still names the room by id. Nil from an older server,
    /// for an unknown room, and for every other kind.
    public let roomLabel: RoomLabel?
    /// A pending Comms reply draft's conversation: who it goes to, on which service, and the
    /// last messages there. Display only (never digested). Nil from an older server, for any
    /// other draft, and once the draft is decided.
    public let conversation: DraftConversation?
    /// Earlier drafts the agent withdrew in favour of this one (it proposed this with
    /// `supersedes`). Nil when there are none, and from an older server.
    public let replaces: [ReplacedDraft]?
    /// A new-conversation draft (`payload.newConversation`): what the service will actually do
    /// with it, in the server's words. Display only. Nil for every other draft and from an older server.
    public let serviceNote: String?

    /// The digest of what this object actually holds, computed locally.
    public var computedDigest: String { ApprovalDigest.digest(kind: kind.rawValue, payload: payload) }

    /// Does the payload on screen hash to the digest the server stated? Check before
    /// offering Send: a mismatch means the draft shown is not the one that would be sent.
    public var digestMatchesPayload: Bool { computedDigest == digest }

    public var isPending: Bool { status == .pending }
}

/// A draft the agent withdrew when it proposed a replacement (`replaces` on the replacement).
public struct ReplacedDraft: Codable, Sendable, Equatable {
    public let id: String
    public let kind: String?
    public let summary: String?
    /// The agent's one-line reason ("wrong conversation"), when it gave one.
    public let reason: String?

    public init(id: String, kind: String? = nil, summary: String? = nil, reason: String? = nil) {
        self.id = id
        self.kind = kind
        self.summary = summary
        self.reason = reason
    }
    private enum CodingKeys: String, CodingKey { case id, kind, summary, reason }
    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = (try? c.decode(String.self, forKey: .id)) ?? ""
        kind = (try? c.decodeIfPresent(String.self, forKey: .kind)) ?? nil
        summary = (try? c.decodeIfPresent(String.self, forKey: .summary)) ?? nil
        reason = (try? c.decodeIfPresent(String.self, forKey: .reason)) ?? nil
    }
}

/// Where a Comms reply draft lands (`conversation` on a message approval). Every field is
/// optional and read leniently: a shape this build does not know never fails the approval.
public struct DraftConversation: Codable, Sendable, Equatable {
    public struct Line: Codable, Sendable, Equatable {
        public let at: Date?
        public let who: String
        public let isSelf: Bool
        public let text: String

        public init(at: Date? = nil, who: String, isSelf: Bool, text: String) {
            self.at = at
            self.who = who
            self.isSelf = isSelf
            self.text = text
        }
        private enum CodingKeys: String, CodingKey { case at, who, text, isSelf = "self" }
        public init(from decoder: any Decoder) throws {
            let c = try decoder.container(keyedBy: CodingKeys.self)
            at = try? c.decodeIfPresent(Date.self, forKey: .at)
            who = try c.decode(String.self, forKey: .who)
            isSelf = (try? c.decodeIfPresent(Bool.self, forKey: .isSelf)) ?? false
            text = try c.decode(String.self, forKey: .text)
        }
    }

    /// The person's or group's name.
    public let title: String?
    /// Lowercased network slug: `imessage`, `sms`, `whatsapp`, …
    public let network: String?
    /// `dm` or `group`.
    public let kind: String?
    /// An iMessage/SMS direct chat's number or address, mostly hidden ("••• ••• 0142").
    public let handle: String?
    /// A forum draft's topic title.
    public let topic: String?
    /// The latest messages, oldest first.
    public let recent: [Line]

    public init(title: String? = nil, network: String? = nil, kind: String? = nil, handle: String? = nil, topic: String? = nil, recent: [Line] = []) {
        self.title = title
        self.network = network
        self.kind = kind
        self.handle = handle
        self.topic = topic
        self.recent = recent
    }

    private struct LenientLine: Decodable {
        let value: Line?
        init(from decoder: any Decoder) throws { value = try? Line(from: decoder) }
    }
    private enum CodingKeys: String, CodingKey { case title, network, kind, handle, topic, recent }
    public init(from decoder: any Decoder) throws {
        let c = try? decoder.container(keyedBy: CodingKeys.self)
        title = (try? c?.decodeIfPresent(String.self, forKey: .title)) ?? nil
        network = (try? c?.decodeIfPresent(String.self, forKey: .network)) ?? nil
        kind = (try? c?.decodeIfPresent(String.self, forKey: .kind)) ?? nil
        handle = (try? c?.decodeIfPresent(String.self, forKey: .handle)) ?? nil
        topic = (try? c?.decodeIfPresent(String.self, forKey: .topic)) ?? nil
        recent = ((try? c?.decodeIfPresent([LenientLine].self, forKey: .recent)) ?? nil)?.compactMap(\.value) ?? []
    }

    /// "iMessage", "SMS", "WhatsApp" … for the card.
    public var serviceName: String? {
        guard let n = network?.lowercased(), !n.isEmpty else { return nil }
        let names = ["imessage": "iMessage", "sms": "SMS", "whatsapp": "WhatsApp", "telegram": "Telegram", "signal": "Signal",
                     "instagram": "Instagram", "messenger": "Messenger", "slack": "Slack", "discord": "Discord", "linkedin": "LinkedIn", "x": "X"]
        return names[n] ?? n.prefix(1).uppercased() + n.dropFirst()
    }
}

/// A Matrix room's readable name, sent beside its id (`roomLabel` on a message approval).
public struct RoomLabel: Codable, Sendable, Equatable {
    /// The person's or room's name ("Sam").
    public let title: String
    /// Lowercased platform slug (`whatsapp`, `telegram`, …), or nil when the source names none.
    public let platform: String?
    /// "<title> on <Platform>", or just the title. Show this.
    public let label: String
    /// The Comms thread this room is a conversation of, when the server's Comms knows it (an
    /// older server sends none). Display only, for "Open in Comms": not part of the digest.
    public let commsThreadId: String?

    public init(title: String, platform: String?, label: String, commsThreadId: String? = nil) {
        self.title = title
        self.platform = platform
        self.label = label
        self.commsThreadId = commsThreadId
    }
}

/// Which recipients of a draft were not on the item it answers ("New recipient"). Pure: the app's
/// approval view labels exactly these. Compares addresses case-insensitively, ignoring surrounding
/// blanks and a `Name <addr>` wrapper. Returns nothing when the original list is unknown (nil) or the
/// kind has no person recipients.
public enum NewRecipients {
    /// The draft's own recipients, in order: To + Cc (email, email-reply), attendees (calendar-invite).
    public static func recipients(kind: ApprovalKind, payload: JSONValue) -> [String] {
        let list: (String) -> [String] = { key in payload[key]?.arrayValue?.compactMap(\.stringValue) ?? [] }
        switch kind {
        case .emailReply: return list("expectTo") + list("cc")
        case .email: return list("to") + list("cc")
        case .calendarInvite: return list("attendees")
        default: return []
        }
    }

    /// The canonical form an address is compared in.
    public static func key(_ address: String) -> String {
        var a = address.trimmingCharacters(in: .whitespacesAndNewlines)
        if let open = a.lastIndex(of: "<"), let close = a.lastIndex(of: ">"), open < close {
            a = String(a[a.index(after: open)..<close]).trimmingCharacters(in: .whitespacesAndNewlines)
        }
        return a.lowercased()
    }

    /// The draft recipients (as written) that are not on the original item.
    public static func newRecipients(kind: ApprovalKind, payload: JSONValue, original: [String]?) -> Set<String> {
        guard let original else { return [] }
        let known = Set(original.map(key))
        return Set(recipients(kind: kind, payload: payload).filter { !known.contains(key($0)) })
    }
}

public extension Approval {
    /// The recipients of this draft that were not on the item it answers. Empty when unknown.
    var newRecipients: Set<String> { NewRecipients.newRecipients(kind: kind, payload: payload, original: originalRecipients) }
}

public struct ApprovalList: Decodable, Sendable, Equatable {
    public let approvals: [Approval]
}

public struct ApprovalDecisionKind: RawRepresentable, Codable, Hashable, Sendable {
    public let rawValue: String
    public init(rawValue: String) { self.rawValue = rawValue }
    public static let send = ApprovalDecisionKind(rawValue: "send")
    public static let cancel = ApprovalDecisionKind(rawValue: "cancel")
    /// With `feedback`, a new turn asks the agent for a new draft.
    public static let revise = ApprovalDecisionKind(rawValue: "revise")
}

// MARK: - Change channel

/// One ids-only notice from `GET /api/omni/events`. Re-read the named resource.
public struct OmniNotice: Codable, Sendable, Equatable {
    /// `thread | approval | card`.
    public let type: String
    public let id: String
    /// thread: `created|working|done|needs-you|waiting|message`; approval:
    /// `pending|sent|failed|unknown|cancelled|revised`; card: the card op.
    public let op: String
    public let threadId: String?
}

// MARK: - Jobs (Hermes cron)

public struct OmniJob: Decodable, Sendable, Equatable, Identifiable {
    /// 12 hex characters.
    public let id: String
    public let name: String?
    /// Hermes' own shape (a string or an object).
    public let schedule: JSONValue?
    public let enabled: Bool?
    public let paused: Bool?
    public let nextRunAt: JSONValue?
    public let lastRunAt: JSONValue?
    public let lastStatus: String?
    /// ≤ 300 characters.
    public let lastError: String?
    public let deliver: JSONValue?
    public let skill: JSONValue?
    public let skills: JSONValue?
    public let `repeat`: JSONValue?
    public let state: JSONValue?
    public let prompt: String?
    public let origin: JSONValue?
    public let noAgent: Bool?
    public let script: String?
    public let monitor: JSONValue?
    public let monitorScript: String?
    public let executed: Bool?
    public let executionMode: String?
    public let reviewedScript: Bool?
    public let canEdit: Bool?
    public let canRun: Bool?
    public let canResume: Bool?

    enum CodingKeys: String, CodingKey {
        case id, name, schedule, enabled, paused, deliver, skill, skills, state, prompt, origin, script, executed, monitor
        case reviewedScript, canEdit, canRun, canResume
        case monitorScript = "monitor_script"
        case noAgent = "no_agent"
        case executionMode = "execution_mode"
        case `repeat`
        case nextRunAt = "next_run_at"
        case lastRunAt = "last_run_at"
        case lastStatus = "last_status"
        case lastError = "last_error"
    }
}

public struct JobList: Decodable, Sendable, Equatable {
    public let jobs: [OmniJob]
}

/// `POST /api/omni/jobs` body: a `prompt` (≤ 5000) or a `skill` is required.
public struct NewJob: Encodable, Sendable, Equatable {
    public var name: String
    public var schedule: String
    public var prompt: String?
    public var skill: String?
    public var deliver: String?

    public init(name: String, schedule: String, prompt: String? = nil, skill: String? = nil, deliver: String? = nil) {
        self.name = name
        self.schedule = schedule
        self.prompt = prompt
        self.skill = skill
        self.deliver = deliver
    }
}

public struct JobEdit: Encodable, Sendable {
    public var name: String?
    public var schedule: String?
    public var prompt: String?
    public init(name: String? = nil, schedule: String? = nil, prompt: String? = nil) {
        self.name = name; self.schedule = schedule; self.prompt = prompt
    }
}

public enum JobAction: String, Sendable {
    case pause, resume, run
}

// MARK: - Today

/// `GET /api/omni/today`. A section that failed on the server is nil and named in `errors`.
public struct OmniToday: Codable, Sendable, Equatable {
    public struct AgendaItem: Codable, Sendable, Equatable {
        public let noteId: String
        public let title: String
        /// As stored on the meeting note (normally RFC 3339).
        public let start: String?
        public let end: String?
        public let location: String?
        public let meetLink: String?
        public let link: String?
    }
    public struct TaskItem: Codable, Sendable, Equatable {
        public let noteId: String
        public let title: String
        public let status: String?
        public let due: String?
        public let priority: String?
        /// The thread working on this task, if one is bound.
        public let threadId: String?
        public let link: String?
    }
    public struct NeedsYou: Codable, Sendable, Equatable {
        public let approvals: [Approval]
        /// TODO(M3): nudges are not built; always empty today.
        public let nudges: [JSONValue]
    }
    public struct InFlight: Codable, Sendable, Equatable {
        public let id: String
        public let title: String?
        public let state: ThreadState?
        public let lastActivityAt: Date?
    }

    public let date: String
    public let agenda: [AgendaItem]?
    public let tasks: [TaskItem]?
    /// `person | account | unset` — how "assigned to me" was resolved.
    public let taskIdentity: String?
    public let needsYou: NeedsYou
    public let inFlight: [InFlight]
    /// TODO(M3): not built; always nil today.
    public let openLoops: JSONValue?
    /// TODO(M3): not built; always nil today.
    public let brief: JSONValue?
    /// Section name → error code (`{"agenda": "query_502"}`).
    public let errors: [String: String]
}

/// One bounded page of open tasks assigned to the authenticated caller.
public struct OmniTasksPage: Codable, Sendable, Equatable {
    public let tasks: [OmniToday.TaskItem]
    public let next: String?
    public let total: Int?
    public let limited: Bool
    public let truncated: Bool
    public let identity: String?
}

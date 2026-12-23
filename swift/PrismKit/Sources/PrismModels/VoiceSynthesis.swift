import Foundation

/// The server's voice engines, plus which one powers the Omni voice. Everything the app
/// needs to use an engine is in its entry: there is no per-engine code in the client.
public struct VoiceProviderCatalog: Decodable, Sendable {
    public let providers: [VoiceProvider]
    /// The owner's "Omni voice is powered by…" setting and its fallback chain. Nil from an older server.
    public let omniVoice: OmniVoiceSetting?
    public init(providers: [VoiceProvider], omniVoice: OmniVoiceSetting? = nil) {
        self.providers = providers; self.omniVoice = omniVoice
    }
}
public struct VoiceProvider: Decodable, Sendable, Identifiable {
    public let id: String
    public let name: String
    public let available: Bool
    /// Why it cannot be used right now (a fixed word from the server), when `available` is false.
    public let reason: String?
    public let cloud: Bool
    public let disclosure: String
    /// `server` (the paired server) or `studio` (the Mac Studio).
    public let location: String
    public let defaultVoiceID: String
    public let voices: [RemoteSpeechVoice]
    public let maxCharacters: Int
    public let maxAudioBytes: Int
    /// The buffered audio type. Nil from an older server, which makes the engine unusable here.
    public let contentType: String?
    public let streams: Bool
    public let sampleRate: Int
    public let maxStreamBytes: Int
    /// Later passages are packed up to this many characters.
    public let packChars: Int
    /// When set, long sentences are spoken as clause chunks of about this size.
    public let clauseChars: Int?

    public init(id: String, name: String, available: Bool, reason: String? = nil, cloud: Bool = false, disclosure: String = "",
                location: String = "server", defaultVoiceID: String, voices: [RemoteSpeechVoice], maxCharacters: Int, maxAudioBytes: Int,
                contentType: String?, streams: Bool = false, sampleRate: Int = 24_000, maxStreamBytes: Int? = nil,
                packChars: Int? = nil, clauseChars: Int? = nil) {
        self.id = id; self.name = name; self.available = available; self.reason = reason; self.cloud = cloud; self.disclosure = disclosure
        self.location = location; self.defaultVoiceID = defaultVoiceID; self.voices = voices
        self.maxCharacters = maxCharacters; self.maxAudioBytes = maxAudioBytes; self.contentType = contentType
        self.streams = streams; self.sampleRate = sampleRate; self.maxStreamBytes = maxStreamBytes ?? sampleRate * 2 * 36
        self.packChars = min(packChars ?? maxCharacters, maxCharacters); self.clauseChars = clauseChars
    }
    private enum CodingKeys: String, CodingKey {
        case id, name, available, reason, cloud, disclosure, location, defaultVoiceID, voices, maxCharacters, maxAudioBytes
        case contentType, streams, sampleRate, maxStreamBytes, packChars, clauseChars
    }
    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        let maxCharacters = try c.decode(Int.self, forKey: .maxCharacters)
        let sampleRate = try c.decodeIfPresent(Int.self, forKey: .sampleRate) ?? 24_000
        self.init(id: try c.decode(String.self, forKey: .id), name: try c.decode(String.self, forKey: .name),
                  available: try c.decode(Bool.self, forKey: .available), reason: try c.decodeIfPresent(String.self, forKey: .reason),
                  cloud: try c.decodeIfPresent(Bool.self, forKey: .cloud) ?? false,
                  disclosure: try c.decodeIfPresent(String.self, forKey: .disclosure) ?? "",
                  location: try c.decodeIfPresent(String.self, forKey: .location) ?? "server",
                  defaultVoiceID: try c.decode(String.self, forKey: .defaultVoiceID), voices: try c.decode([RemoteSpeechVoice].self, forKey: .voices),
                  maxCharacters: maxCharacters, maxAudioBytes: try c.decode(Int.self, forKey: .maxAudioBytes),
                  contentType: try c.decodeIfPresent(String.self, forKey: .contentType),
                  streams: try c.decodeIfPresent(Bool.self, forKey: .streams) ?? false, sampleRate: sampleRate,
                  maxStreamBytes: try c.decodeIfPresent(Int.self, forKey: .maxStreamBytes),
                  packChars: try c.decodeIfPresent(Int.self, forKey: .packChars), clauseChars: try c.decodeIfPresent(Int.self, forKey: .clauseChars))
    }
    /// How this engine's audio is requested and checked. Nil when the app cannot play what it sends
    /// (an older server that names no audio type, or a type this app does not decode).
    public var format: VoiceEngineFormat? { VoiceEngineFormat(self) }
}
public struct RemoteSpeechVoice: Decodable, Sendable, Identifiable, Equatable {
    public let id: String
    public let name: String
    public let language: String
    public init(id: String, name: String, language: String = "en-US") { self.id = id; self.name = name; self.language = language }
}
/// What one engine sends back, taken from its catalog entry. The two audio types are the ones the
/// player decodes; nothing here depends on which engine it is.
public struct VoiceEngineFormat: Sendable, Equatable {
    public static let playableTypes: Set<String> = ["audio/mpeg", "audio/wav"]
    public let contentType: String
    public let maxCharacters: Int
    public let maxAudioBytes: Int
    public let streams: Bool
    public let sampleRate: Int
    public let maxStreamBytes: Int
    public init?(contentType: String?, maxCharacters: Int, maxAudioBytes: Int, streams: Bool = false, sampleRate: Int = 24_000, maxStreamBytes: Int? = nil) {
        guard let contentType, Self.playableTypes.contains(contentType), maxCharacters > 0, maxCharacters <= 4000,
              maxAudioBytes > 0, maxAudioBytes <= 10 * 1024 * 1024, sampleRate >= 8000, sampleRate <= 48_000 else { return nil }
        self.contentType = contentType; self.maxCharacters = maxCharacters; self.maxAudioBytes = maxAudioBytes
        self.streams = streams; self.sampleRate = sampleRate
        // Never more than 60 s of mono 16-bit audio, whatever the catalog says.
        self.maxStreamBytes = min(max(1, maxStreamBytes ?? sampleRate * 2 * 36), sampleRate * 2 * 60)
    }
    public init?(_ provider: VoiceProvider) {
        self.init(contentType: provider.contentType, maxCharacters: provider.maxCharacters, maxAudioBytes: provider.maxAudioBytes,
                  streams: provider.streams, sampleRate: provider.sampleRate, maxStreamBytes: provider.maxStreamBytes)
    }
}
/// "Omni voice is powered by…": one choice for every device, kept on the server.
public struct OmniVoiceSetting: Decodable, Sendable, Equatable {
    public let engineID: String?
    public let voiceID: String?
    /// True when the owner chose it; false when it is the server's default.
    public let chosen: Bool
    public let updatedAt: String?
    /// In order: the choice, the other engines, then Apple on the device.
    public let chain: [VoiceChainStep]
    public init(engineID: String?, voiceID: String?, chosen: Bool = false, updatedAt: String? = nil, chain: [VoiceChainStep]) {
        self.engineID = engineID; self.voiceID = voiceID; self.chosen = chosen; self.updatedAt = updatedAt; self.chain = chain
    }
}
public struct VoiceChainStep: Decodable, Sendable, Equatable {
    /// `engine` or `apple`.
    public let kind: String
    public let engineID: String?
    public let voiceID: String?
    public init(kind: String, engineID: String? = nil, voiceID: String? = nil) { self.kind = kind; self.engineID = engineID; self.voiceID = voiceID }
    public static func engine(_ engineID: String, voice voiceID: String) -> VoiceChainStep { VoiceChainStep(kind: "engine", engineID: engineID, voiceID: voiceID) }
    public static let apple = VoiceChainStep(kind: "apple")
}
public struct OmniVoiceSettingResponse: Decodable, Sendable { public let omniVoice: OmniVoiceSetting }
public struct VoiceSynthesisRequest: Encodable, Sendable {
    public let sessionID: String
    public let requestID: String
    public let providerID: String
    public let voiceID: String
    public let text: String
    /// How the engine's audio is checked (from its catalog entry). Not sent to the server.
    public let format: VoiceEngineFormat?
    public init(sessionID: String, requestID: String, providerID: String, voiceID: String, text: String, format: VoiceEngineFormat? = nil) {
        self.sessionID = sessionID; self.requestID = requestID; self.providerID = providerID; self.voiceID = voiceID; self.text = text; self.format = format
    }
    private enum CodingKeys: String, CodingKey { case sessionID, requestID, providerID, voiceID, text }
}

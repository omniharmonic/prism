import Foundation
import PrismTransport

extension OmniClient {
    public func voiceProviders() async throws -> VoiceProviderCatalog {
        try await transport.send(.get("/api/omni/voice/providers"))
    }
    /// The owner's "Omni voice is powered by…" setting.
    public func omniVoiceSetting() async throws -> OmniVoiceSetting {
        let response: OmniVoiceSettingResponse = try await transport.send(.get("/api/omni/voice/setting"))
        return response.omniVoice
    }
    /// Choose the engine and voice that power the Omni voice on every device (nil = the server's default).
    public func setOmniVoice(engineID: String?, voiceID: String?) async throws -> OmniVoiceSetting {
        struct Body: Encodable {
            let engineID: String?; let voiceID: String?
            func encode(to encoder: any Encoder) throws {
                var c = encoder.container(keyedBy: Keys.self)
                if let engineID { try c.encode(engineID, forKey: .engineID); try c.encode(voiceID ?? "", forKey: .voiceID) }
                else { try c.encodeNil(forKey: .engineID) }
            }
            enum Keys: String, CodingKey { case engineID, voiceID }
        }
        let response: OmniVoiceSettingResponse = try await transport.send(.json("PUT", "/api/omni/voice/setting", body: Body(engineID: engineID, voiceID: voiceID)))
        return response.omniVoice
    }
    /// Buffered speech from any engine. The audio type and limits come from the engine's catalog
    /// entry (`request.format`); a request without one is refused before any network call.
    public func synthesizeVoice(_ request: VoiceSynthesisRequest) async throws -> Data {
        guard let format = request.format else { throw PrismError.invalidRequest("Unsupported speech provider.") }
        let contentType = format.contentType
        let maximumCharacters = format.maxCharacters
        let maximumAudioBytes = format.maxAudioBytes
        guard request.text.utf16.count <= maximumCharacters, !request.text.isEmpty else { throw PrismError.invalidRequest("The speech passage is too long or empty.") }
        var call = try PrismRequest.json("POST", "/api/omni/voice/synthesis", body: request)
        call.timeout = 40
        let response: PrismResponse = try await transport.send(call)
        guard response.header("Content-Type")?.split(separator: ";").first?.trimmingCharacters(in: .whitespaces) == contentType,
              !response.body.isEmpty, response.body.count <= maximumAudioBytes else {
            throw PrismError.decoding("The speech server returned unsupported or oversized audio.")
        }
        if contentType == "audio/wav" {
            // Validate the container signature; playback owns full PCM decoding.
            guard response.body.count >= 44,
                  response.body.prefix(4) == Data("RIFF".utf8),
                  response.body.dropFirst(8).prefix(4) == Data("WAVE".utf8) else {
                throw PrismError.decoding("The speech server returned an invalid WAV container.")
            }
        }
        return response.body
    }
    /// Streamed speech from an engine whose catalog entry says it streams. The server answers
    /// `audio/pcm` (mono s16le at the engine's sample rate) or, when it cannot stream, the same
    /// buffered audio as ``synthesizeVoice(_:)``.
    public func streamVoice(_ request: VoiceSynthesisRequest) async throws -> VoiceAudio {
        guard let format = request.format, format.streams else { throw PrismError.invalidRequest("This voice does not stream.") }
        guard request.text.utf16.count <= format.maxCharacters, !request.text.isEmpty else { throw PrismError.invalidRequest("The speech passage is too long or empty.") }
        let call = try PrismRequest.json("POST", "/api/omni/voice/synthesis/stream", body: request)
        let (head, body) = try await transport.openByteStream(call, accept: "audio/pcm, \(format.contentType)")
        let type = head.header("Content-Type")?.split(separator: ";").first?.trimmingCharacters(in: .whitespaces)
        switch type {
        case format.contentType:
            let limit = format.maxAudioBytes
            var data = Data()
            for try await chunk in body {
                data.append(chunk)
                if data.count > limit { throw PrismError.decoding("The speech server returned unsupported or oversized audio.") }
            }
            guard !data.isEmpty else { throw PrismError.decoding("The speech server returned unsupported or oversized audio.") }
            return .encoded(data)
        case "audio/pcm":
            guard head.header("X-Audio-Sample-Rate") == String(format.sampleRate) else {
                throw PrismError.decoding("The speech server returned an unsupported sample rate.")
            }
            let streamLimit = format.maxStreamBytes
            let (chunks, continuation) = AsyncThrowingStream<Data, any Error>.makeStream()
            let pump = Task {
                var total = 0
                do {
                    for try await chunk in body {
                        total += chunk.count
                        if total > streamLimit { throw PrismError.decoding("The speech server returned oversized audio.") }
                        continuation.yield(chunk)
                    }
                    continuation.finish()
                } catch {
                    continuation.finish(throwing: error)
                }
            }
            continuation.onTermination = { _ in pump.cancel() }
            return .pcm(PCMVoiceStream(sampleRate: format.sampleRate, chunks: chunks, cancel: { pump.cancel() }))
        default:
            throw PrismError.decoding("The speech server returned unsupported audio.")
        }
    }
    public func cancelVoiceSynthesis(sessionID: String, requestID: String) async throws {
        guard UUID(uuidString: requestID) != nil, UUID(uuidString: sessionID) != nil else { throw PrismError.invalidRequest("Invalid speech request identifier.") }
        struct Body: Encodable { let sessionID: String }
        let _: PrismResponse = try await transport.send(.json("DELETE", "/api/omni/voice/synthesis/\(requestID)", body: Body(sessionID: sessionID)))
    }
}

/// The streamed audio the app's player accepts: mono s16le at 24 kHz, at most 36 s. An engine that
/// streams at another rate is played from its buffered audio instead.
public enum OmniVoiceStream {
    public static let sampleRate = 24_000
    public static let maxBytes = 1_728_000
}

public struct PCMVoiceStream: Sendable {
    public let sampleRate: Int
    public let chunks: AsyncThrowingStream<Data, any Error>
    public let cancel: @Sendable () -> Void
    public init(sampleRate: Int, chunks: AsyncThrowingStream<Data, any Error>, cancel: @escaping @Sendable () -> Void) {
        self.sampleRate = sampleRate; self.chunks = chunks; self.cancel = cancel
    }
}

public enum VoiceAudio: Sendable {
    case encoded(Data)
    case pcm(PCMVoiceStream)
}

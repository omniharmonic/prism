import Foundation
import OmniClient
import PrismAuth
import PrismTestSupport
import PrismTransport
import XCTest
import os

final class VoiceSynthesisTests: XCTestCase {
    /// Stand-ins for what the server's catalog says about each engine (the client has no table of its own).
    private static let formats: [String: VoiceEngineFormat] = [
        "long-mp3": VoiceEngineFormat(contentType: "audio/mpeg", maxCharacters: 4000, maxAudioBytes: 10 * 1024 * 1024)!,
        "kokoro-local": VoiceEngineFormat(contentType: "audio/wav", maxCharacters: 160, maxAudioBytes: 1_440_044)!,
        "omni-voice": VoiceEngineFormat(contentType: "audio/mpeg", maxCharacters: 300, maxAudioBytes: 1_048_576, streams: true, sampleRate: 24_000, maxStreamBytes: 1_728_000)!,
    ]
    private static func format(_ id: String) -> VoiceEngineFormat? { formats[id] }
    private static func wav(frames: Int = 1) -> Data {
        var data = Data()
        func ascii(_ text: String) { data.append(contentsOf: text.utf8) }
        func little<T: FixedWidthInteger>(_ value: T) {
            var value = value.littleEndian
            withUnsafeBytes(of: &value) { data.append(contentsOf: $0) }
        }
        ascii("RIFF"); little(UInt32(36 + frames * 2)); ascii("WAVEfmt ")
        little(UInt32(16)); little(UInt16(1)); little(UInt16(1))
        little(UInt32(24000)); little(UInt32(48000)); little(UInt16(2)); little(UInt16(16))
        ascii("data"); little(UInt32(frames * 2)); data.append(Data(repeating: 0, count: frames * 2))
        return data
    }
    func make(_ handler: @escaping StubServer.Handler) throws -> (OmniClient, StubServer) {
        let server = StubServer(handler)
        let origin = try ServerOrigin("https://prism.example.com")
        let store = InMemoryTokenStore(); try store.setToken(TestTokens.device, for: origin)
        return (OmniClient(transport: PrismClient(origin: origin, tokenStore: store, session: server.session)), server)
    }
    func testAuthenticatedDirectAudioAndExactSessionCancellationContract() async throws {
        let (client, server) = try make { request in
            if request.method == "DELETE" { return .json(200, #"{"ok":true}"#) }
            return .response(status: 200, headers: ["Content-Type": "audio/mpeg", "Cache-Control": "no-store"], chunks: [Data([1, 2, 3])])
        }
        let sessionID = UUID().uuidString; let requestID = UUID().uuidString
        let request = VoiceSynthesisRequest(sessionID: sessionID, requestID: requestID, providerID: "long-mp3", voiceID: "a-voice", text: "Hello, Benjamin.", format: Self.format("long-mp3"))
        let audio = try await client.synthesizeVoice(request)
        XCTAssertEqual(audio, Data([1, 2, 3]))
        XCTAssertEqual(server.requests.first?.path, "/api/omni/voice/synthesis")
        XCTAssertEqual(server.requests.first?.header("Authorization"), "Bearer \(TestTokens.device)")
        let body = try JSONDecoder().decode([String: String].self, from: server.requests[0].body)
        XCTAssertEqual(body["text"], request.text); XCTAssertEqual(body["sessionID"], sessionID)
        try await client.cancelVoiceSynthesis(sessionID: sessionID, requestID: requestID)
        XCTAssertEqual(server.requests.last?.method, "DELETE")
        XCTAssertEqual(server.requests.last?.path, "/api/omni/voice/synthesis/\(requestID)")
        XCTAssertEqual(try JSONDecoder().decode([String: String].self, from: server.requests[1].body), ["sessionID": sessionID])
    }
    func testUnsupportedAudioAndOversizedTextFailWithoutNarrationOrNetworkRetry() async throws {
        let (client, server) = try make { _ in .json(200, #"{"audio_path":"/tmp/private.mp3"}"#) }
        let request = VoiceSynthesisRequest(sessionID: UUID().uuidString, requestID: UUID().uuidString, providerID: "long-mp3", voiceID: "a-voice", text: "Hello", format: Self.format("long-mp3"))
        do { _ = try await client.synthesizeVoice(request); XCTFail("Do not treat filesystem JSON as playable audio") } catch {}
        let tooLong = VoiceSynthesisRequest(sessionID: request.sessionID, requestID: request.requestID, providerID: request.providerID, voiceID: request.voiceID, text: String(repeating: "👋", count: 2001), format: Self.format(request.providerID))
        do { _ = try await client.synthesizeVoice(tooLong); XCTFail("UTF-16 limit must reject this text") } catch {}
        XCTAssertEqual(server.requests.count, 1)
    }
    func testKokoroAcceptsOnlyWAVAndProviderContentTypesCannotCross() async throws {
        for (provider, type, succeeds) in [
            ("kokoro-local", "audio/wav; charset=binary", true),
            ("kokoro-local", "audio/mpeg", false),
            ("long-mp3", "audio/wav", false),
            ("unknown", "audio/wav", false)
        ] {
            let (client, server) = try make { _ in
                .response(status: 200, headers: ["Content-Type": type, "Cache-Control": "no-store"], chunks: [Self.wav()])
            }
            let request = VoiceSynthesisRequest(sessionID: UUID().uuidString, requestID: UUID().uuidString, providerID: provider, voiceID: "af_heart", text: "Hello", format: Self.format(provider))
            do {
                let data = try await client.synthesizeVoice(request)
                XCTAssertTrue(succeeds); XCTAssertEqual(data, Self.wav())
            } catch { XCTAssertFalse(succeeds) }
            XCTAssertEqual(server.requests.count, provider == "unknown" ? 0 : 1)
        }
    }
    func testKokoroRejectsEmptyAndOversizedAudio() async throws {
        for body in [Data(), Data([1, 2, 3]), Data(repeating: 0, count: 1_440_045)] {
            let (client, _) = try make { _ in
                .response(status: 200, headers: ["Content-Type": "audio/wav", "Cache-Control": "no-store"], chunks: [body])
            }
            let request = VoiceSynthesisRequest(sessionID: UUID().uuidString, requestID: UUID().uuidString, providerID: "kokoro-local", voiceID: "af_heart", text: "Hello", format: Self.format("kokoro-local"))
            do { _ = try await client.synthesizeVoice(request); XCTFail("Audio must be nonempty and bounded") } catch {}
        }
    }
    func testKokoroEnforcesUTF16AndAudioLimitsAtBoundary() async throws {
        let wav = Self.wav(frames: 720_000)
        XCTAssertEqual(wav.count, 1_440_044)
        let (client, server) = try make { _ in
            .response(status: 200, headers: ["Content-Type": "audio/wav", "Cache-Control": "no-store"], chunks: [wav])
        }
        let accepted = VoiceSynthesisRequest(sessionID: UUID().uuidString, requestID: UUID().uuidString, providerID: "kokoro-local", voiceID: "af_heart", text: String(repeating: "👋", count: 80), format: Self.format("kokoro-local"))
        let rendered = try await client.synthesizeVoice(accepted)
        XCTAssertEqual(rendered, wav)
        let rejected = VoiceSynthesisRequest(sessionID: accepted.sessionID, requestID: accepted.requestID, providerID: accepted.providerID, voiceID: accepted.voiceID, text: accepted.text + "a", format: Self.format(accepted.providerID))
        do { _ = try await client.synthesizeVoice(rejected); XCTFail("161 UTF-16 units must fail before network") } catch {}
        XCTAssertEqual(server.requests.count, 1)
    }
    func testOmniVoiceStudioRequestReachesNetworkAndReturnsMP3() async throws {
        let (client, server) = try make { _ in
            .response(status: 200, headers: ["Content-Type": "audio/mpeg", "Cache-Control": "no-store"], chunks: [Data([1, 2, 3])])
        }
        let sessionID = UUID().uuidString
        let request = VoiceSynthesisRequest(sessionID: sessionID, requestID: UUID().uuidString, providerID: "omni-voice", voiceID: "tara", text: "Mm-hm.", format: Self.format("omni-voice"))
        let audio = try await client.synthesizeVoice(request)
        XCTAssertEqual(audio, Data([1, 2, 3]))
        XCTAssertEqual(server.requests.count, 1)
        XCTAssertEqual(server.requests.first?.method, "POST")
        XCTAssertEqual(server.requests.first?.path, "/api/omni/voice/synthesis")
        XCTAssertEqual(server.requests.first?.header("Authorization"), "Bearer \(TestTokens.device)")
        let body = try JSONDecoder().decode([String: String].self, from: server.requests[0].body)
        XCTAssertEqual(body["providerID"], "omni-voice"); XCTAssertEqual(body["voiceID"], "tara")
        XCTAssertEqual(body["text"], "Mm-hm."); XCTAssertEqual(body["sessionID"], sessionID)
    }
    func testOmniVoiceEnforcesCharacterLimitContentTypeAndAudioSize() async throws {
        func request(_ text: String) -> VoiceSynthesisRequest {
            VoiceSynthesisRequest(sessionID: UUID().uuidString, requestID: UUID().uuidString, providerID: "omni-voice", voiceID: "tara", text: text, format: Self.format("omni-voice"))
        }
        // 300 accepted, 301 refused before any network call.
        let (client, server) = try make { _ in
            .response(status: 200, headers: ["Content-Type": "audio/mpeg", "Cache-Control": "no-store"], chunks: [Data([1])])
        }
        _ = try await client.synthesizeVoice(request(String(repeating: "a", count: 300)))
        do { _ = try await client.synthesizeVoice(request(String(repeating: "a", count: 301))); XCTFail("301 characters must fail before network") } catch {}
        XCTAssertEqual(server.requests.count, 1)
        // WAV is not an omni-voice content type.
        let (wavClient, _) = try make { _ in
            .response(status: 200, headers: ["Content-Type": "audio/wav", "Cache-Control": "no-store"], chunks: [Self.wav()])
        }
        do { _ = try await wavClient.synthesizeVoice(request("Hello")); XCTFail("omni-voice is audio/mpeg only") } catch {}
        // Audio size boundary: 1,048,576 accepted, one more refused.
        for (size, succeeds) in [(1_048_576, true), (1_048_577, false)] {
            let (sizeClient, _) = try make { _ in
                .response(status: 200, headers: ["Content-Type": "audio/mpeg", "Cache-Control": "no-store"], chunks: [Data(repeating: 1, count: size)])
            }
            do { _ = try await sizeClient.synthesizeVoice(request("Hello")); XCTAssertTrue(succeeds) } catch { XCTAssertFalse(succeeds) }
        }
    }
    private func omniRequest(_ text: String = "Mm-hm.", provider: String = "omni-voice") -> VoiceSynthesisRequest {
        VoiceSynthesisRequest(sessionID: UUID().uuidString, requestID: UUID().uuidString, providerID: provider, voiceID: "tara", text: text, format: Self.format(provider))
    }
    private func collect(_ stream: PCMVoiceStream) async throws -> Data {
        var all = Data()
        for try await chunk in stream.chunks { all.append(chunk) }
        return all
    }
    func testStreamVoicePCMYieldsChunksInOrder() async throws {
        let payload = Data((0..<12_000).map { UInt8($0 % 253) })
        let (client, server) = try make { _ in
            .response(status: 200, headers: ["Content-Type": "audio/pcm", "X-Audio-Sample-Rate": "24000"], chunks: [payload.prefix(7), payload.dropFirst(7)])
        }
        let request = omniRequest()
        let audio = try await client.streamVoice(request)
        guard case .pcm(let stream) = audio else { return XCTFail("expected pcm") }
        XCTAssertEqual(stream.sampleRate, 24_000)
        let joined = try await collect(stream)
        XCTAssertEqual(joined, payload)
        XCTAssertEqual(server.requests.count, 1)
        XCTAssertEqual(server.requests[0].method, "POST")
        XCTAssertEqual(server.requests[0].path, "/api/omni/voice/synthesis/stream")
        XCTAssertEqual(server.requests[0].header("Accept"), "audio/pcm, audio/mpeg")
        // Same body as the buffered call for the same request.
        _ = try? await client.synthesizeVoice(request)
        XCTAssertEqual(server.requests.count, 2)
        XCTAssertEqual(try JSONDecoder().decode([String: String].self, from: server.requests[0].body), try JSONDecoder().decode([String: String].self, from: server.requests[1].body))
    }
    func testStreamVoiceMP3FallbackIsValidatedLikeSynthesize() async throws {
        let (client, _) = try make { _ in .response(status: 200, headers: ["Content-Type": "audio/mpeg"], chunks: [Data([1, 2]), Data([3])]) }
        let audio = try await client.streamVoice(omniRequest())
        guard case .encoded(let data) = audio else { return XCTFail("expected encoded") }
        XCTAssertEqual(data, Data([1, 2, 3]))
        let (empty, _) = try make { _ in .response(status: 200, headers: ["Content-Type": "audio/mpeg"], chunks: []) }
        do { _ = try await empty.streamVoice(omniRequest()); XCTFail("empty mp3 must fail") } catch {
            guard case PrismError.decoding = error else { return XCTFail("expected decoding, got \(error)") }
        }
        let (big, _) = try make { _ in .response(status: 200, headers: ["Content-Type": "audio/mpeg"], chunks: [Data(repeating: 1, count: 1_048_577)]) }
        do { _ = try await big.streamVoice(omniRequest()); XCTFail("oversize mp3 must fail") } catch {
            guard case PrismError.decoding = error else { return XCTFail("expected decoding, got \(error)") }
        }
    }
    func testStreamVoiceRequiresTheSampleRateHeader() async throws {
        for headers in [["Content-Type": "audio/pcm"], ["Content-Type": "audio/pcm", "X-Audio-Sample-Rate": "16000"], ["Content-Type": "audio/wav"]] {
            let (client, _) = try make { _ in .response(status: 200, headers: headers, chunks: [Data([1, 2])]) }
            do { _ = try await client.streamVoice(omniRequest()); XCTFail("must fail: \(headers)") } catch {
                guard case PrismError.decoding = error else { return XCTFail("expected decoding, got \(error)") }
            }
        }
    }
    func testStreamVoiceEnforcesTheByteCap() async throws {
        let (client, _) = try make { _ in
            .response(status: 200, headers: ["Content-Type": "audio/pcm", "X-Audio-Sample-Rate": "24000"], chunks: [Data(repeating: 1, count: OmniVoiceStream.maxBytes + 2)])
        }
        guard case .pcm(let stream) = try await client.streamVoice(omniRequest()) else { return XCTFail("expected pcm") }
        do { _ = try await collect(stream); XCTFail("must exceed cap") } catch {
            guard case PrismError.decoding = error else { return XCTFail("expected decoding, got \(error)") }
        }
        // Exactly maxBytes is fine.
        let (ok, _) = try make { _ in
            .response(status: 200, headers: ["Content-Type": "audio/pcm", "X-Audio-Sample-Rate": "24000"], chunks: [Data(repeating: 1, count: OmniVoiceStream.maxBytes)])
        }
        guard case .pcm(let s2) = try await ok.streamVoice(omniRequest()) else { return XCTFail("expected pcm") }
        let n = try await collect(s2).count
        XCTAssertEqual(n, OmniVoiceStream.maxBytes)
    }
    func testCancellingAPCMStreamClosesTheConnection() async throws {
        let stopped = expectation(description: "the server sees the client close the connection")
        let opened = OSAllocatedUnfairLock(initialState: 0)
        let (client, _) = try make { _ in
            opened.withLock { $0 += 1 }
            return .open(status: 200, headers: ["Content-Type": "audio/pcm", "X-Audio-Sample-Rate": "24000"],
                         chunks: [Data(repeating: 1, count: 4800)], onStop: { stopped.fulfill() })
        }
        guard case .pcm(let stream) = try await client.streamVoice(omniRequest()) else { return XCTFail("expected pcm") }
        var iterator = stream.chunks.makeAsyncIterator()
        let first = try await iterator.next()
        XCTAssertEqual(first?.count, 4800, "the first chunk arrives while the body is still open")
        stream.cancel()
        // A safety bound only: well under the session's request timeout, so a timeout cannot pass this.
        await fulfillment(of: [stopped], timeout: 2)
        XCTAssertEqual(opened.withLock { $0 }, 1)
    }
    func testStreamVoiceRefusesAnEngineThatDoesNotStream() async throws {
        let (client, server) = try make { _ in .response(status: 200, headers: ["Content-Type": "audio/mpeg"], chunks: [Data([1])]) }
        do { _ = try await client.streamVoice(omniRequest(provider: "long-mp3")); XCTFail("must refuse") } catch {
            guard case PrismError.invalidRequest = error else { return XCTFail("expected invalidRequest, got \(error)") }
        }
        XCTAssertEqual(server.requests.count, 0)
    }
    func testACatalogEntryCarriesEverythingNeededToUseItsEngine() async throws {
        let (client, _) = try make { _ in .json(200, #"""
        {"providers":[
          {"id":"studio-b","name":"Second model","location":"studio","available":true,"cloud":false,"disclosure":"Made on your Mac Studio.","defaultVoiceID":"ada","voices":[{"id":"ada","name":"Ada","language":"en-US"},{"id":"bo","name":"Bo","language":"en-GB"}],"maxCharacters":400,"maxAudioBytes":2097152,"contentType":"audio/wav","streams":true,"sampleRate":24000,"maxStreamBytes":1728000,"packChars":200,"clauseChars":60},
          {"id":"kokoro-local","name":"Kokoro","location":"server","available":false,"reason":"not_installed","cloud":false,"disclosure":"","defaultVoiceID":"af_heart","voices":[{"id":"af_heart","name":"Heart","language":"en-US"}],"maxCharacters":160,"maxAudioBytes":1440044,"contentType":"audio/wav","streams":false,"sampleRate":24000,"maxStreamBytes":1728000,"packChars":160,"clauseChars":null}],
         "omniVoice":{"engineID":"studio-b","voiceID":"bo","chosen":true,"updatedAt":"2026-12-07T00:00:00.000Z","chain":[{"kind":"engine","engineID":"studio-b","voiceID":"bo"},{"kind":"engine","engineID":"kokoro-local","voiceID":"af_heart"},{"kind":"apple"}]}}
        """#) }
        let catalog = try await client.voiceProviders()
        let first = try XCTUnwrap(catalog.providers.first)
        XCTAssertEqual(first.location, "studio"); XCTAssertEqual(first.packChars, 200); XCTAssertEqual(first.clauseChars, 60)
        XCTAssertEqual(first.format, VoiceEngineFormat(contentType: "audio/wav", maxCharacters: 400, maxAudioBytes: 2_097_152, streams: true, sampleRate: 24_000, maxStreamBytes: 1_728_000))
        XCTAssertEqual(catalog.providers[1].reason, "not_installed"); XCTAssertNil(catalog.providers[1].clauseChars)
        XCTAssertEqual(catalog.omniVoice?.engineID, "studio-b"); XCTAssertEqual(catalog.omniVoice?.chosen, true)
        XCTAssertEqual(catalog.omniVoice?.chain, [.engine("studio-b", voice: "bo"), .engine("kokoro-local", voice: "af_heart"), .apple])
    }
    func testAnOlderServersCatalogDecodesButItsEnginesAreNotUsable() async throws {
        let (client, server) = try make { _ in .json(200, #"{"providers":[{"id":"omni-voice","name":"Omni voice · Studio","available":true,"cloud":false,"disclosure":"","defaultVoiceID":"tara","voices":[{"id":"tara","name":"Tara","language":"en-US"}],"maxCharacters":300,"maxAudioBytes":1048576}]}"#) }
        let catalog = try await client.voiceProviders()
        XCTAssertNil(catalog.omniVoice)
        let entry = try XCTUnwrap(catalog.providers.first)
        XCTAssertNil(entry.format, "no audio type named: the app cannot check what it would receive")
        XCTAssertEqual(entry.packChars, 300); XCTAssertFalse(entry.streams)
        // Without a format nothing is sent.
        let request = VoiceSynthesisRequest(sessionID: UUID().uuidString, requestID: UUID().uuidString, providerID: entry.id, voiceID: "tara", text: "Hello", format: entry.format)
        do { _ = try await client.synthesizeVoice(request); XCTFail("must refuse") } catch { guard case PrismError.invalidRequest = error else { return XCTFail("\(error)") } }
        XCTAssertEqual(server.requests.count, 1, "only the catalog call")
    }
    func testAnyEngineIsUsedFromItsCatalogEntryWithNoClientTable() async throws {
        // An engine id this client has never heard of, with its own type and limits.
        let format = try XCTUnwrap(VoiceEngineFormat(contentType: "audio/wav", maxCharacters: 12, maxAudioBytes: 64, streams: true, sampleRate: 24_000))
        let (client, server) = try make { request in
            request.path.hasSuffix("/stream")
                ? .response(status: 200, headers: ["Content-Type": "audio/pcm", "X-Audio-Sample-Rate": "24000"], chunks: [Data([1, 2])])
                : .response(status: 200, headers: ["Content-Type": "audio/wav"], chunks: [Self.wav()])
        }
        func request(_ text: String) -> VoiceSynthesisRequest {
            VoiceSynthesisRequest(sessionID: UUID().uuidString, requestID: UUID().uuidString, providerID: "brand-new-engine", voiceID: "v", text: text, format: format)
        }
        let wav = try await client.synthesizeVoice(request("Hello"))
        XCTAssertEqual(wav, Self.wav())
        guard case .pcm = try await client.streamVoice(request("Hello")) else { return XCTFail("expected pcm") }
        do { _ = try await client.synthesizeVoice(request("thirteen chars")); XCTFail("over the engine's own limit") } catch {}
        XCTAssertEqual(server.requests.count, 2)
        // The body never carries the format: the server accepts exactly five keys.
        let keys = try XCTUnwrap(JSONSerialization.jsonObject(with: server.requests[0].body) as? [String: Any]).keys.sorted()
        XCTAssertEqual(keys, ["providerID", "requestID", "sessionID", "text", "voiceID"])
        XCTAssertNil(VoiceEngineFormat(contentType: "application/json", maxCharacters: 10, maxAudioBytes: 10))
        XCTAssertNil(VoiceEngineFormat(contentType: nil, maxCharacters: 10, maxAudioBytes: 10))
    }
    func testOmniVoiceSettingIsReadAndChangedOnTheServer() async throws {
        let answer = #"{"omniVoice":{"engineID":"kokoro-local","voiceID":"af_heart","chosen":true,"updatedAt":null,"chain":[{"kind":"engine","engineID":"kokoro-local","voiceID":"af_heart"},{"kind":"apple"}]}}"#
        let (client, server) = try make { _ in .json(200, answer) }
        let read = try await client.omniVoiceSetting()
        XCTAssertEqual(read.engineID, "kokoro-local")
        let changed = try await client.setOmniVoice(engineID: "kokoro-local", voiceID: "af_heart")
        XCTAssertEqual(changed.chain.last, .apple)
        XCTAssertEqual(server.requests[0].method, "GET"); XCTAssertEqual(server.requests[0].path, "/api/omni/voice/setting")
        XCTAssertEqual(server.requests[1].method, "PUT"); XCTAssertEqual(server.requests[1].path, "/api/omni/voice/setting")
        XCTAssertEqual(try JSONDecoder().decode([String: String].self, from: server.requests[1].body), ["engineID": "kokoro-local", "voiceID": "af_heart"])
        _ = try await client.setOmniVoice(engineID: nil, voiceID: nil)
        XCTAssertEqual(String(decoding: server.requests[2].body, as: UTF8.self), #"{"engineID":null}"#)
    }
}

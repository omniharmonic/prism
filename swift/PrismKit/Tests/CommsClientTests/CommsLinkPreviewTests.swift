import CommsClient
import Foundation
import PrismAuth
import PrismModels
import PrismTestSupport
import PrismTransport
import XCTest

/// Link previews: `message.link`, the "Show link previews" setting, `capabilities.linkPreviews`
/// and `GET /threads/:id/messages/:messageId/link-preview`.
final class CommsLinkPreviewTests: XCTestCase {
    let origin = try! ServerOrigin("https://prism.example.com")
    static let base = #""id":"$m1","threadId":"th_1","channel":{"network":"whatsapp","accountLabel":null},"source":{"network":"whatsapp","eventId":"$m1","ref":"$m1"},"sender":{"id":"@a:hs","name":"Ann","avatar":null,"isSelf":false,"isOmni":false},"sentAt":"2026-11-22T10:00:00.000Z","body":{"plain":"https://a.example/x","spans":[]},"attachments":[],"linkPreviews":[],"reactions":[],"delivery":null,"redacted":false"#

    func make(_ handler: @escaping StubServer.Handler) throws -> (CommsClient, StubServer) {
        let server = StubServer(handler)
        let store = InMemoryTokenStore()
        try store.setToken(TestTokens.device, for: origin)
        return (CommsClient(client: PrismClient(origin: origin, tokenStore: store, session: server.session)), server)
    }

    func decodeMessage(_ json: String) throws -> CommsMessage {
        let d = JSONDecoder()
        d.dateDecodingStrategy = .custom { dec in
            let s = try dec.singleValueContainer().decode(String.self)
            let f = ISO8601DateFormatter()
            f.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
            return f.date(from: s) ?? Date(timeIntervalSince1970: 0)
        }
        return try d.decode(CommsMessage.self, from: Data(json.utf8))
    }

    func testMessageDecodesWithAndWithoutLink() throws {
        let with = try decodeMessage("{\(Self.base),\"link\":{\"url\":\"https://a.example/x\",\"auto\":false}}")
        XCTAssertEqual(with.link, CommsLinkCandidate(url: "https://a.example/x", auto: false))
        let without = try decodeMessage("{\(Self.base)}")
        XCTAssertNil(without.link)
    }

    func testSettingsDecodeAndPatchOnlyTheChange() throws {
        let old = try JSONDecoder().decode(CommsNotifySettings.self, from: Data(#"{"linkPreviews":false}"#.utf8))
        XCTAssertEqual(old.linkPreviews, false)
        let older = try JSONDecoder().decode(CommsNotifySettings.self, from: Data("{}".utf8))
        XCTAssertNil(older.linkPreviews, "an older server: no toggle to show")
        var new = old
        new.linkPreviews = true
        let patch = CommsNotifySettingsPatch.diff(from: old, to: new)
        let body = try XCTUnwrap(JSONSerialization.jsonObject(with: JSONEncoder().encode(patch)) as? [String: Any])
        XCTAssertEqual(body.count, 1)
        XCTAssertEqual(body["linkPreviews"] as? Bool, true)
    }

    func testCapabilitiesLinkPreviewsOffWhenMissing() throws {
        let caps = #"{"integration":"comms","clientId":"comms-native","restricted":true,"schemaVersions":[1],"operations":[],"networks":[]}"#
        XCTAssertFalse(try JSONDecoder().decode(CommsCapabilities.self, from: Data(caps.utf8)).linkPreviewsEnabled)
        let on = caps.replacingOccurrences(of: "\"networks\":[]", with: "\"networks\":[],\"linkPreviews\":{\"enabled\":true}")
        XCTAssertTrue(try JSONDecoder().decode(CommsCapabilities.self, from: Data(on.utf8)).linkPreviewsEnabled)
    }

    func testLinkPreviewCallsTheEncodedRouteAndDecodesState() async throws {
        let (comms, server) = try make { _ in
            .json(200, #"{"preview":{"url":"https://a.example/x","title":"A page","siteName":"A","imageToken":"tok"},"state":"ready"}"#)
        }
        let r = try await comms.linkPreview(threadID: "th_1", messageID: "$e/1:hs", tap: true)
        XCTAssertEqual(r.state, .ready)
        XCTAssertEqual(r.preview?.title, "A page")
        XCTAssertEqual(r.preview?.imageToken, "tok")
        let req = server.requests[0]
        XCTAssertEqual(req.method, "GET")
        XCTAssertTrue(req.url.absoluteString.contains("/api/comms/threads/th_1/messages/%24e%2F1%3Ahs/link-preview"), req.url.absoluteString)
        XCTAssertEqual(req.query["tap"], "1")
        _ = try await comms.linkPreview(threadID: "th_1", messageID: "$m1", tap: false)
        XCTAssertEqual(server.requests[1].query["tap"], "0")
    }

    func testUnknownStateReadsAsNone() async throws {
        let (comms, _) = try make { _ in .json(200, #"{"preview":null,"state":"later"}"#) }
        let r = try await comms.linkPreview(threadID: "th_1", messageID: "$m1", tap: true)
        XCTAssertEqual(r.state, CommsLinkPreviewResult.State.none)
        XCTAssertNil(r.preview)
    }

    func testBadIdsRefusedLocally() async throws {
        let (comms, server) = try make { _ in .json(200, "{}") }
        for (t, m) in [("../x", "$m1"), ("th_1", ""), ("th_1", String(repeating: "x", count: 513))] {
            do {
                _ = try await comms.linkPreview(threadID: t, messageID: m, tap: true)
                XCTFail("expected a local refusal for \(t) / \(m.prefix(8))")
            } catch {}
        }
        XCTAssertEqual(server.requests.count, 0)
    }
}

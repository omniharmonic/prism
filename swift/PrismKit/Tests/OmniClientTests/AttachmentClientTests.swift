import Foundation
import OmniClient
import PrismAuth
import PrismTestSupport
import PrismTransport
import XCTest

/// `GET /api/attachments/:id` — vault pictures and videos Omni puts in its answers. Loaded with
/// the device bearer from the configured origin only, like Comms media.
final class AttachmentClientTests: XCTestCase {
    let origin = try! ServerOrigin("https://prism.example.com")
    let id = "a_0123456789abcdefABCD_-"

    func make(maxResponseBytes: Int = 32 * 1024 * 1024, _ handler: @escaping StubServer.Handler) throws -> (OmniClient, StubServer) {
        let server = StubServer(handler)
        let store = InMemoryTokenStore()
        try store.setToken(TestTokens.device, for: origin)
        return (OmniClient(transport: PrismClient(origin: origin, tokenStore: store, session: server.session, maxResponseBytes: maxResponseBytes)), server)
    }

    // attachment_uses_bearer_and_origin_only
    func testAttachmentUsesBearerAndOriginOnly() async throws {
        let (omni, server) = try make { r in
            r.path == "/api/attachments/a_0123456789abcdefABCD_-"
                ? .response(status: 200, headers: ["Content-Type": "image/png"], chunks: [Data([0x89, 0x50, 0x4E, 0x47])])
                : .json(404, #"{"error":"not_found"}"#)
        }
        let (data, mime) = try await omni.attachment(id: id)
        XCTAssertEqual(data, Data([0x89, 0x50, 0x4E, 0x47]))
        XCTAssertEqual(mime, "image/png")
        XCTAssertEqual(server.requests.count, 1)
        let seen = server.requests[0]
        XCTAssertEqual(seen.method, "GET")
        XCTAssertEqual(seen.url.scheme, "https")
        XCTAssertEqual(seen.url.host, "prism.example.com")
        XCTAssertEqual(seen.header("Authorization"), "Bearer \(TestTokens.device)")

        // No Content-Type: the bytes still come back, typed as unknown.
        server.setHandler { _ in .response(status: 200, chunks: [Data([1])]) }
        let (_, unnamed) = try await omni.attachment(id: id)
        XCTAssertEqual(unnamed, "application/octet-stream")

        // A redirect (to anywhere) is refused, never followed with the bearer.
        server.setHandler { _ in .redirect(status: 302, to: "https://evil.example.net/a.png") }
        do { _ = try await omni.attachment(id: id); XCTFail("followed a redirect") } catch {
            XCTAssertEqual(error as? PrismError, .redirectRefused(status: 302))
        }
        XCTAssertFalse(server.requests.contains { $0.url.host == "evil.example.net" })

        // Anything that is not an attachment id is refused before sending: no path tricks.
        let before = server.requests.count
        for bad in ["a_short", "../threads", "a_0123456789abcdefABCD_-/x", "https://evil.example.net/a_0123456789abcdefABCD_-", "a_0123456789abcdefABCD_-?x=1", "b_0123456789abcdefABCD_-", "a_0123456789abcdefABCD%2"] {
            do { _ = try await omni.attachment(id: bad); XCTFail("accepted \(bad)") } catch {
                guard case PrismError.invalidRequest = error else { return XCTFail("\(bad): \(error)") }
            }
        }
        XCTAssertEqual(server.requests.count, before, "nothing sent for a bad id")

        // A gone attachment (owning note deleted or trashed) is a plain 404.
        server.setHandler { _ in .json(404, #"{"error":"not_found"}"#) }
        do { _ = try await omni.attachment(id: id); XCTFail() } catch {
            XCTAssertEqual((error as? PrismError)?.httpStatus, 404)
        }
    }

    // attachment_cap_enforced
    func testAttachmentCapEnforced() async throws {
        XCTAssertEqual(OmniClient.attachmentMaxBytes, 200 * 1024 * 1024)
        // Not held to the client's small JSON cap (a video is far bigger than any JSON page)…
        let (omni, _) = try make(maxResponseBytes: 32) { _ in
            .response(status: 200, headers: ["Content-Type": "video/mp4"], chunks: [Data(repeating: 7, count: 64)])
        }
        let (data, mime) = try await omni.attachment(id: id)
        XCTAssertEqual(data.count, 64)
        XCTAssertEqual(mime, "video/mp4")
        // …but over the cap it is refused.
        do { _ = try await omni.attachment(id: id, maxBytes: 63); XCTFail("accepted a body over the cap") } catch {
            XCTAssertEqual(error as? PrismError, .decoding("response too large"))
        }
        // A caller can lower the cap, never raise it past 200 MiB.
        XCTAssertEqual(OmniClient.attachmentCap(Int.max), OmniClient.attachmentMaxBytes)
        XCTAssertEqual(OmniClient.attachmentCap(10), 10)
    }
}

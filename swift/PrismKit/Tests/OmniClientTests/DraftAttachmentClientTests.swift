import CryptoKit
import Foundation
import OmniClient
import PrismAuth
import PrismModels
import PrismTestSupport
import PrismTransport
import XCTest

/// Files on an email draft: the app is given the server's copy only when its bytes hash to the
/// sha256 inside the payload the approval's digest covers, and it tells the server it can show them.
final class DraftAttachmentClientTests: XCTestCase {
    private static let bytes = Data("%PDF-1.7\nthe invoice\n%%EOF\n".utf8)
    private static let sha = SHA256.hash(data: bytes).map { String(format: "%02x", $0) }.joined()
    private static let id = "da_AAAAAAAAAAAAAAAAAAAAAA"

    private func make(_ handler: @escaping StubServer.Handler) throws -> (OmniClient, StubServer) {
        let origin = try ServerOrigin("https://prism.example.com")
        let server = StubServer(handler)
        let store = InMemoryTokenStore()
        try store.setToken(TestTokens.device, for: origin)
        return (OmniClient(transport: PrismClient(origin: origin, tokenStore: store, session: server.session)), server)
    }

    private func approval(attachments: String) throws -> Approval {
        let payload = #"{"to":["kevin@example.com"],"subject":"Invoice","body":"Attached.","attachments":\#(attachments)}"#
        let value = try JSONDecoder().decode(JSONValue.self, from: Data(payload.utf8))
        let digest = ApprovalDigest.digest(kind: "email", payload: value)
        let json = #"{"id":"apr_1","kind":"email","payload":\#(payload),"digest":"\#(digest)","status":"pending","threadId":null,"summary":null,"createdAt":"2026-12-07T15:00:00.000Z","expiresAt":"2099-01-01T00:00:00.000Z"}"#
        return try PrismJSON.decoder().decode(Approval.self, from: Data(json.utf8))
    }

    private var fact: String { #"{"id":"\#(Self.id)","name":"Invoice 2026-12.pdf","mime":"application/pdf","size":\#(Self.bytes.count),"sha256":"\#(Self.sha)"}"# }

    func testTheModelReadsExactlyWhatTheDigestCovers() throws {
        let a = try approval(attachments: "[\(fact)]")
        XCTAssertTrue(a.digestMatchesPayload)
        let file = try XCTUnwrap(a.emailAttachments.first)
        XCTAssertEqual(file, DraftAttachment(id: Self.id, name: "Invoice 2026-12.pdf", mime: "application/pdf", size: Self.bytes.count, sha256: Self.sha))
        XCTAssertTrue(file.isPDF)
        XCTAssertTrue(file.matches(Self.bytes))
        XCTAssertFalse(file.matches(Self.bytes + Data([0x20])))
        XCTAssertFalse(file.matches(Data(Self.bytes.reversed())))
        XCTAssertEqual(DraftAttachment(file.json), file, "a fact survives the edit round trip unchanged")
    }

    func testTheServersCopyIsReturnedOnlyWhenItHashesToTheDraftsSha256() async throws {
        let a = try approval(attachments: "[\(fact)]")
        let file = a.emailAttachments[0]
        let (omni, server) = try make { _ in .response(status: 200, headers: ["Content-Type": "application/pdf"], chunks: [Self.bytes]) }
        let data = try await omni.approvalAttachment(approval: a, attachment: file)
        XCTAssertEqual(data, Self.bytes)
        let seen = server.requests[0]
        XCTAssertEqual(seen.method, "GET")
        XCTAssertEqual(seen.path, "/api/omni/approvals/apr_1/attachments/\(Self.id)")
        XCTAssertEqual(seen.header("Authorization"), "Bearer \(TestTokens.device)")

        // Other bytes (same length, or longer) are never handed to the viewer.
        for other in [Data(Self.bytes.reversed()), Self.bytes + Data("x".utf8), Data()] {
            let (bad, _) = try make { _ in .response(status: 200, chunks: [other]) }
            do {
                _ = try await bad.approvalAttachment(approval: a, attachment: file)
                XCTFail("returned bytes that are not the approved ones")
            } catch OmniError.localDigestMismatch(let approvalId) {
                XCTAssertEqual(approvalId, "apr_1")
            }
        }
    }

    func testAFileThatIsNotOnTheDraftIsNeverRequested() async throws {
        let a = try approval(attachments: "[\(fact)]")
        let (omni, server) = try make { _ in .response(status: 200, chunks: [Self.bytes]) }
        let foreign = DraftAttachment(id: "da_BBBBBBBBBBBBBBBBBBBBBB", name: "x.pdf", mime: "application/pdf", size: Self.bytes.count, sha256: Self.sha)
        let renamed = DraftAttachment(id: Self.id, name: "other.pdf", mime: "application/pdf", size: Self.bytes.count, sha256: Self.sha)
        for file in [foreign, renamed] {
            do { _ = try await omni.approvalAttachment(approval: a, attachment: file); XCTFail("asked for a file the draft does not name") } catch {}
        }
        XCTAssertTrue(server.requests.isEmpty)
    }

    func testADecisionSaysThisBuildShowsAttachments() async throws {
        let a = try approval(attachments: "[\(fact)]")
        let json = #"{"id":"apr_1","kind":"email","payload":{"to":["kevin@example.com"],"subject":"Invoice","body":"Attached.","attachments":[\#(fact)]},"digest":"\#(a.digest)","status":"sent","threadId":null,"summary":null,"createdAt":"2026-12-07T15:00:00.000Z","expiresAt":"2099-01-01T00:00:00.000Z"}"#
        let (omni, server) = try make { _ in .json(200, #"{"approval":\#(json)}"#) }
        _ = try await omni.decide(shown: a, .send, idempotencyKey: .random())
        XCTAssertEqual(server.requests[0].header("X-Omni-Features"), OmniClient.features)
        XCTAssertTrue(OmniClient.features.split(separator: ",").contains("comms-drafts"))
        XCTAssertTrue(OmniClient.features.split(separator: ",").contains("email-attachments"))
    }
}

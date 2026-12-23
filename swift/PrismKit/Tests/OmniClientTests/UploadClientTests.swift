import Foundation
import OmniClient
import PrismAuth
import PrismTestSupport
import PrismTransport
import XCTest

/// Attaching pictures to a message: `POST|GET|DELETE /api/omni/uploads`, and the turn that names them.
final class UploadClientTests: XCTestCase {
    private let id = "u_0123456789abcdefABCD_-"

    private func make(_ handler: @escaping StubServer.Handler) throws -> (OmniClient, StubServer) {
        let origin = try ServerOrigin("https://prism.example.com")
        let server = StubServer(handler)
        let store = InMemoryTokenStore()
        try store.setToken(TestTokens.device, for: origin)
        return (OmniClient(transport: PrismClient(origin: origin, tokenStore: store, session: server.session)), server)
    }

    func testUploadIsOneMultipartFilePartWithTheBearer() async throws {
        let (omni, server) = try make { _ in .json(201, #"{"id":"u_0123456789abcdefABCD_-","name":"shot.jpg","mime":"image/jpeg","size":3,"kind":"image"}"#) }
        let up = try await omni.uploadImage(Data([0xFF, 0xD8, 0xFF]), filename: "../My \"shot\".jpg")
        XCTAssertEqual(up, OmniUpload(id: id, name: "shot.jpg", mime: "image/jpeg", size: 3))
        let seen = server.requests[0]
        XCTAssertEqual(seen.method, "POST")
        XCTAssertEqual(seen.path, "/api/omni/uploads")
        XCTAssertEqual(seen.header("Authorization"), "Bearer \(TestTokens.device)")
        let type = try XCTUnwrap(seen.header("Content-Type"))
        XCTAssertTrue(type.hasPrefix("multipart/form-data; boundary=OmniBoundary-"))
        let boundary = String(type.dropFirst("multipart/form-data; boundary=".count))
        var expected = Data("--\(boundary)\r\nContent-Disposition: form-data; name=\"file\"; filename=\"My shot.jpg\"\r\nContent-Type: application/octet-stream\r\n\r\n".utf8)
        expected.append(Data([0xFF, 0xD8, 0xFF]))
        expected.append(Data("\r\n--\(boundary)--\r\n".utf8))
        XCTAssertEqual(seen.body, expected)
    }

    func testUploadRefusedLocallyWhenEmptyOrOverTheCap() async throws {
        let (omni, server) = try make { _ in .json(201, "{}") }
        do { _ = try await omni.uploadImage(Data(), filename: "a.jpg"); XCTFail("sent an empty file") } catch {}
        do { _ = try await omni.uploadImage(Data(count: OmniClient.uploadMaxBytes + 1), filename: "a.jpg"); XCTFail("sent a file over the cap") } catch {}
        XCTAssertTrue(server.requests.isEmpty)
    }

    func testADocumentIsStreamedFromItsFileAndCappedAt25MB() async throws {
        let (omni, server) = try make { _ in .json(201, #"{"id":"u_0123456789abcdefABCD_-","name":"report.pdf","mime":"application/pdf","size":9,"kind":"file"}"#) }
        let dir = FileManager.default.temporaryDirectory.appendingPathComponent("omni-upload-test-\(UUID().uuidString)")
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: dir) }
        let file = dir.appendingPathComponent("report.pdf")
        try Data("%PDF-1.7\n".utf8).write(to: file)
        let up = try await omni.uploadFile(at: file, filename: "Q3 \"report\".pdf")
        XCTAssertEqual(up.kind, "file")
        XCTAssertFalse(up.isImage)
        let seen = server.requests[0]
        XCTAssertEqual(seen.path, "/api/omni/uploads")
        let type = try XCTUnwrap(seen.header("Content-Type"))
        let boundary = String(type.dropFirst("multipart/form-data; boundary=".count))
        XCTAssertEqual(String(decoding: seen.body, as: UTF8.self), "--\(boundary)\r\nContent-Disposition: form-data; name=\"file\"; filename=\"Q3 report.pdf\"\r\nContent-Type: application/octet-stream\r\n\r\n%PDF-1.7\n\r\n--\(boundary)--\r\n")
        // The temporary multipart body is gone afterwards.
        let left = try FileManager.default.contentsOfDirectory(atPath: FileManager.default.temporaryDirectory.path).filter { $0.hasPrefix("omni-upload-") && $0.hasSuffix(".multipart") }
        XCTAssertEqual(left, [])

        let empty = dir.appendingPathComponent("empty.txt")
        try Data().write(to: empty)
        do { _ = try await omni.uploadFile(at: empty, filename: "empty.txt"); XCTFail("sent an empty file") } catch {}
        do { _ = try await omni.uploadFile(at: dir.appendingPathComponent("missing.pdf"), filename: "missing.pdf"); XCTFail("sent a missing file") } catch {}
        let big = dir.appendingPathComponent("big.csv")
        FileManager.default.createFile(atPath: big.path, contents: nil)
        let handle = try FileHandle(forWritingTo: big)
        try handle.truncate(atOffset: UInt64(OmniClient.fileMaxBytes + 1))
        try handle.close()
        do { _ = try await omni.uploadFile(at: big, filename: "big.csv"); XCTFail("sent a file over the cap") } catch {}
        XCTAssertEqual(server.requests.count, 1)
    }

    func testReadAndDeleteTakeOnlyAnUploadID() async throws {
        let (omni, server) = try make { r in
            r.method == "DELETE" ? .json(200, #"{"ok":true}"#) : .response(status: 200, headers: ["Content-Type": "image/png"], chunks: [Data([1, 2])])
        }
        let bytes = try await omni.upload(id: id)
        XCTAssertEqual(bytes, Data([1, 2]))
        try await omni.deleteUpload(id: id)
        XCTAssertEqual(server.requests.map { "\($0.method) \($0.path)" }, ["GET /api/omni/uploads/\(id)", "DELETE /api/omni/uploads/\(id)"])
        for bad in ["", "a_0123456789abcdefABCD_-", "u_short", "u_0123456789abcdefABCD_/", "../u_0123456789abcdefABCD"] {
            XCTAssertFalse(OmniClient.isUploadID(bad))
            do { _ = try await omni.upload(id: bad); XCTFail("read \(bad)") } catch {}
            do { try await omni.deleteUpload(id: bad); XCTFail("deleted \(bad)") } catch {}
        }
        XCTAssertEqual(server.requests.count, 2)
    }

    func testTurnNamesItsAttachmentsAndMayHaveNoText() async throws {
        let (omni, server) = try make { _ in .json(202, #"{"turnId":"turn_1","status":"running"}"#) }
        _ = try await omni.startTurn(threadID: "omni_abc", text: "", attachmentIDs: [id])
        _ = try await omni.startTurn(threadID: "omni_abc", text: "plain")
        XCTAssertEqual(try JSONDecoder().decode(JSONValue.self, from: server.requests[0].body), ["text": "", "attachmentIds": [.string(id)]])
        // Without attachments the body is exactly what it always was.
        XCTAssertEqual(server.requests[1].bodyString, #"{"text":"plain"}"#)
    }

    func testMessagesAndTheModelMenuCarryTheNewFields() throws {
        let message = try PrismJSON.decoder().decode(OmniMessage.self, from: Data(#"{"id":7,"role":"user","text":"","attachments":[{"id":"u_0123456789abcdefABCD_-","name":"a.png","mime":"image/png","size":9,"kind":"image"},{"id":"u_0123456789abcdefABCD_0","name":null,"mime":null,"size":null,"kind":"image","expired":true}]}"#.utf8))
        XCTAssertEqual(message.attachments.map(\.expired), [false, true])
        XCTAssertEqual(message.attachments[0].name, "a.png")
        let old = try PrismJSON.decoder().decode(OmniMessage.self, from: Data(#"{"id":7,"role":"user","text":"hi"}"#.utf8))
        XCTAssertEqual(old.attachments, [])
        let menu = try PrismJSON.decoder().decode(ModelMenu.self, from: Data(#"{"enabled":true,"hermesDefault":null,"hermesDefaultVision":false,"models":[{"provider":"lmstudio","providerName":"LM Studio","model":"qwen","available":true,"isHermesDefault":false,"vision":false},{"provider":"x","providerName":"X","model":"y","available":true,"isHermesDefault":false}]}"#.utf8))
        XCTAssertEqual(menu.hermesDefaultVision, false)
        XCTAssertEqual(menu.models.map(\.vision), [false, nil])
    }
}

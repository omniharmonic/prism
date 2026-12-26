import Foundation
import PrismAuth
import PrismTestSupport
import XCTest

final class ServerIdentityTests: XCTestCase {
    private let origin = try! ServerOrigin("https://prism.example.com")

    private func identify(_ handler: @escaping StubServer.Handler) async -> PrismServerIdentity {
        await PrismServerIdentifier(session: StubServer(handler).session).identify(origin)
    }

    func testAPrismServerNamesItsVersionAndNoCredentialIsSent() async {
        let server = StubServer { _ in .json(200, #"{"version":"0.9.6","api":3,"license":"AGPL-3.0-only","source":"https://example.com"}"#) }
        let result = await PrismServerIdentifier(session: server.session).identify(origin)
        XCTAssertEqual(result, .prism(version: "0.9.6"))
        XCTAssertEqual(server.requests.map(\.path), ["/api/version"])
        XCTAssertNil(server.requests.first?.header("Authorization"))
    }

    func testAServerOlderThanTheVersionRouteIsKnownByItsHealth() async {
        for (status, body) in [(200, #"{"ok":true,"vault":true}"#), (503, #"{"ok":false,"vault":false}"#)] {
            let result = await identify { $0.path == "/health" ? .json(status, body) : .json(403, #"{"error":"forbidden"}"#) }
            XCTAssertEqual(result, .prism(version: nil))
        }
    }

    func testSomethingElseIsNotAPrismServer() async {
        let page = await identify { _ in .response(status: 200, chunks: [Data("<html></html>".utf8)]) }
        XCTAssertEqual(page, .other(status: 200))
        let otherAPI = await identify { _ in .json(200, #"{"version":"2.1.0","ok":true}"#) }
        XCTAssertEqual(otherAPI, .other(status: 200))
        let redirect = await identify { _ in .redirect(status: 302, to: "https://login.example.net/") }
        XCTAssertEqual(redirect, .other(status: 302))
    }

    func testNoAnswerIsUnreachable() async {
        let offline = await identify { _ in .failure(.cannotFindHost) }
        XCTAssertEqual(offline, .unreachable("host not found"))
        let gateway = await identify { _ in .json(502, "{}") }
        XCTAssertEqual(gateway, .unreachable("HTTP 502"))
    }

    func testVersionsCompareAsNumbers() {
        XCTAssertEqual(PrismServerIdentifier.isVersion("0.9.2", olderThan: "0.9.5"), true)
        XCTAssertEqual(PrismServerIdentifier.isVersion("0.9.5", olderThan: "0.9.5"), false)
        XCTAssertEqual(PrismServerIdentifier.isVersion("0.9.10", olderThan: "0.9.5"), false)
        XCTAssertEqual(PrismServerIdentifier.isVersion("1.0.0-beta.1", olderThan: "0.9.5"), false)
        XCTAssertNil(PrismServerIdentifier.isVersion("dev", olderThan: "0.9.5"))
    }

    func testATypedAddressGetsItsScheme() throws {
        for (typed, value) in [("prism.example.com", "https://prism.example.com"), (" Prism.Example.com:8443/ ", "https://prism.example.com:8443"),
                               ("localhost:8787", "http://localhost:8787"), ("127.0.0.1", "http://127.0.0.1"), ("[::1]:8787", "http://[::1]:8787"),
                               ("localhost.example.com", "https://localhost.example.com"), ("https://a.example", "https://a.example")] {
            XCTAssertEqual(try ServerOrigin(typed: typed).value, value, typed)
        }
        // The rules are the same as ever.
        for bad in ["", "myserver", "//prism.example.com", "user@prism.example.com", "prism.example.com/x", "prism example.com", "http://prism.example.com", "localhost:1940"] {
            XCTAssertThrowsError(try ServerOrigin(typed: bad), bad)
        }
    }
}

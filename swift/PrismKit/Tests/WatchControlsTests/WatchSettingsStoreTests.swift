import CommsClient
import OmniClient
import PrismAuth
import PrismModels
import PrismTestSupport
import PrismTransport
@testable import WatchControls
import XCTest
import os

@MainActor
final class WatchSettingsStoreTests: XCTestCase {
    private struct Fake: Sendable {
        var held = WatchSettings(), writes: [WatchSettingsPatch] = [], asked: [String] = []
        var present = true, readError: PrismError?, writeError: PrismError?
        /// The server saves, but its answer is lost.
        var losesAnswer = false
    }
    private let fake = OSAllocatedUnfairLock(initialState: Fake())
    private func make() -> WatchSettingsStore {
        let fake = fake
        return WatchSettingsStore(
            read: { try fake.withLock { if let e = $0.readError { throw e }; return $0.held } },
            write: { p in try fake.withLock {
                $0.writes.append(p)
                if let e = $0.writeError { if $0.losesAnswer { $0.held = $0.held.applying(p) }; throw e }
                $0.held = $0.held.applying(p)
                return $0.held
            } },
            confirm: { why in fake.withLock { $0.asked.append(why); return $0.present } })
    }
    private func failure(_ status: Int, _ code: String) -> PrismError { .rejected(ServerFailure(status: status, code: code, detail: nil, body: Data())) }

    func testOnlyTheChangeIsSentAndTheServersAnswerIsShown() async {
        let store = make()
        await store.load()
        XCTAssertEqual(store.settings, WatchSettings())
        fake.withLock { $0.held.commsApprovals = .worn } // changed in the other app meanwhile
        await store.change(.init(speak: true))
        XCTAssertEqual(fake.withLock { $0.writes }, [.init(speak: true)])
        XCTAssertEqual(store.settings, WatchSettings(speak: true, commsApprovals: .worn))
        XCTAssertEqual(fake.withLock { $0.asked }, [], "the voice needs no Face ID")
    }

    func testAllowingMoreAsksForTheOwnerAndAllowingLessDoesNot() async {
        let store = make()
        await store.load()
        fake.withLock { $0.present = false }
        await store.change(.init(omniApprovals: .worn))
        XCTAssertEqual(store.settings.omniApprovals, .off)
        XCTAssertEqual(fake.withLock { $0.writes.count }, 0)
        XCTAssertNotNil(store.problem)
        fake.withLock { $0.present = true }
        await store.change(.init(omniApprovals: .on))
        XCTAssertEqual(store.settings.omniApprovals, .on)
        XCTAssertNil(store.problem)
        await store.change(.init(omniApprovals: .worn))
        await store.change(.init(omniApprovals: .off))
        XCTAssertEqual(store.settings.omniApprovals, .off)
        XCTAssertEqual(fake.withLock { $0.asked.count }, 2)
    }

    func testAFailedChangeGoesBackAndALostAnswerShowsWhatTheServerHolds() async {
        let store = make()
        await store.load()
        fake.withLock { $0.writeError = .unreachable("offline") }
        await store.change(.init(commsApprovals: .on))
        XCTAssertEqual(store.settings.commsApprovals, .off)
        XCTAssertNotNil(store.problem)
        fake.withLock { $0.losesAnswer = true }
        await store.change(.init(commsApprovals: .on))
        XCTAssertEqual(store.settings.commsApprovals, .on)
        XCTAssertNil(store.problem)
    }

    func testAnOlderServerIsSaidPlainlyAndAnOutageIsNotMistakenForOne() async {
        for e in [failure(404, "not_found"), failure(502, "vault_unreachable"), .decoding("x")] {
            fake.withLock { $0.readError = e }
            let store = make()
            await store.load()
            XCTAssertEqual(store.phase, .unsupported)
            await store.change(.init(speak: true))
            XCTAssertEqual(fake.withLock { $0.writes.count }, 0)
        }
        fake.withLock { $0.readError = .unreachable("offline") }
        let store = make()
        await store.load()
        guard case .failed = store.phase else { return XCTFail("\(store.phase)") }
        fake.withLock { $0.readError = nil }
        await store.load()
        XCTAssertEqual(store.phase, .loaded)
    }

    func testBothClientsSpeakTheSameWireFormat() async throws {
        let server = StubServer { _ in .json(200, #"{"watch":{"speak":true,"volume":40,"omniApprovals":"worn","commsApprovals":"on"}}"#) }
        let origin = try ServerOrigin("https://prism.example.com")
        let tokens = InMemoryTokenStore(); try tokens.setToken(TestTokens.device, for: origin)
        let transport = PrismClient(origin: origin, tokenStore: tokens, session: server.session)
        let omni = OmniClient(transport: transport), comms = CommsClient(client: transport)
        let want = WatchSettings(speak: true, volume: 40, omniApprovals: .worn, commsApprovals: .on)
        let a = try await omni.watchSettings(), b = try await omni.setWatchSettings(.init(omniApprovals: .worn))
        let c = try await comms.watchSettings(), d = try await comms.setWatchSettings(.init(volume: 40))
        XCTAssertEqual([a, b, c, d], [want, want, want, want])
        XCTAssertEqual(server.requests.map { "\($0.method) \($0.path)" }, ["GET /api/omni/watch", "PUT /api/omni/watch", "GET /api/comms/watch", "PUT /api/comms/watch"])
        XCTAssertEqual(String(decoding: server.requests[1].body, as: UTF8.self), #"{"omniApprovals":"worn"}"#)
        XCTAssertEqual(String(decoding: server.requests[3].body, as: UTF8.self), #"{"volume":40}"#)
    }

    func testAVolumeSetElsewhereShowsTheNearestStep() {
        XCTAssertEqual([10, 54, 56, 85, 100].map(WatchSettingsView.step), [40, 40, 70, 70, 100])
    }
}

import Foundation

/// What answers at an address: a Prism Server, something else, or nothing.
public enum PrismServerIdentity: Sendable, Equatable {
    /// A Prism Server. `version` is its release (`0.9.6`); nil when it is older than `GET /api/version`.
    case prism(version: String?)
    /// Something answered, but not as a Prism Server does.
    case other(status: Int)
    /// No answer, or only a gateway's 5xx (sanitised reason, no URL).
    case unreachable(String)
}

/// Asks an address who it is, without a credential: `GET /api/version`, and for a server older
/// than that route, `GET /health`. Says nothing about which apps the server is set up for.
public struct PrismServerIdentifier: Sendable {
    private let session: URLSession

    /// `session` must not follow redirects — use ``PrismURLSession/make(requestTimeout:configure:)``.
    public init(session: URLSession = PrismURLSession.make(requestTimeout: 10)) {
        self.session = session
    }

    public func identify(_ origin: ServerOrigin) async -> PrismServerIdentity {
        do {
            let (status, answer) = try await get(origin, "/api/version")
            if status == 200, let version = answer?["version"] as? String, answer?["api"] is NSNumber { return .prism(version: version) }
            if (500...599).contains(status) { return .unreachable("HTTP \(status)") }
            // 503 is a real answer here: the server is up and its vault is not.
            let (healthStatus, health) = try await get(origin, "/health")
            if [200, 503].contains(healthStatus), health?["ok"] is Bool, health?["vault"] is Bool { return .prism(version: nil) }
            return .other(status: status)
        } catch {
            return .unreachable(prismSanitizedReason(error))
        }
    }

    private func get(_ origin: ServerOrigin, _ path: String) async throws -> (Int, [String: Any]?) {
        var request = URLRequest(url: try origin.url(path: path))
        request.setValue("application/json", forHTTPHeaderField: "Accept")
        let (data, response) = try await session.data(for: request)
        return ((response as? HTTPURLResponse)?.statusCode ?? 0, (try? JSONSerialization.jsonObject(with: data)) as? [String: Any])
    }

    /// Is release `version` older than `minimum`? nil when either is not `n.n.n` (a suffix such as
    /// `-beta.1` is ignored).
    public static func isVersion(_ version: String, olderThan minimum: String) -> Bool? {
        func parts(_ text: String) -> [Int]? {
            let numbers = text.prefix { $0 != "-" && $0 != "+" }.split(separator: ".", omittingEmptySubsequences: false).map { Int($0) }
            return numbers.count == 3 && !numbers.contains(nil) ? numbers.compactMap { $0 } : nil
        }
        guard let a = parts(version), let b = parts(minimum) else { return nil }
        return a.lexicographicallyPrecedes(b)
    }
}

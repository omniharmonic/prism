import Foundation
import PrismTransport

extension OmniClient {
    /// The largest attachment body accepted: the server's import cap (200 MiB), the same as
    /// Comms media (`CommsClient.mediaMaxBytes`).
    public static let attachmentMaxBytes = 200 * 1024 * 1024

    /// `GET /api/attachments/:id` — a picture or video Omni saved into the vault and put in an
    /// answer (`![title](/api/attachments/a_…)`). Returns the bytes and the `Content-Type`
    /// (`application/octet-stream` when the server named none).
    ///
    /// The server requires the bearer, so this is the only way to load one: never `AsyncImage`,
    /// `URLSession.shared` or a web view. The transport builds the URL from the configured
    /// origin (a full URL is never accepted), attaches the bearer only there, and refuses
    /// redirects. `id` must be exactly an attachment id (`a_` + 22 of `A–Z a–z 0–9 _ -`);
    /// anything else is refused before sending. A 404 means the attachment is gone (its note
    /// was deleted or trashed). `maxBytes` can lower the 200 MiB cap, never raise it.
    public func attachment(id: String, maxBytes: Int = OmniClient.attachmentMaxBytes) async throws -> (Data, String) {
        guard Self.isAttachmentID(id) else { throw PrismError.invalidRequest("attachment id refused") }
        var request = PrismRequest.get("/api/attachments/\(id)")
        request.maxResponseBytes = Self.attachmentCap(maxBytes)
        let response = try await transport.send(request)
        return (response.body, response.header("Content-Type") ?? "application/octet-stream")
    }

    /// `maxBytes`, held to 1…``attachmentMaxBytes``.
    public static func attachmentCap(_ maxBytes: Int) -> Int {
        min(max(maxBytes, 1), attachmentMaxBytes)
    }

    /// `a_` followed by exactly 22 characters of `A–Z a–z 0–9 _ -` (the server's id shape).
    public static func isAttachmentID(_ id: String) -> Bool {
        let bytes = Array(id.utf8)
        guard bytes.count == 24, bytes[0] == 0x61, bytes[1] == 0x5F else { return false }
        return bytes[2...].allSatisfy { c in
            (c >= 0x30 && c <= 0x39) || (c >= 0x41 && c <= 0x5A) || (c >= 0x61 && c <= 0x7A) || c == 0x5F || c == 0x2D
        }
    }
}

import CryptoKit
import Foundation

/// One file an email draft carries (`payload.attachments[i]` of an `email` / `email-reply` approval).
///
/// Every field is a fact the SERVER derived from its own copy of the file when the draft was
/// proposed, and the approval's digest covers the whole ordered list. So the person approves
/// these exact bytes: the app shows the copy the server holds (``sha256`` is checked again on
/// the bytes it receives, see `OmniClient.approvalAttachment`), and the sender refuses any
/// file that does not hash to it.
public struct DraftAttachment: Sendable, Equatable, Identifiable, Hashable {
    /// The server's id of its copy (`da_…`).
    public let id: String
    /// The file name the recipient will see.
    public let name: String
    /// The type the server read from the content (`application/pdf`, …).
    public let mime: String
    public let size: Int
    /// Lowercase hex SHA-256 of the bytes that would be sent.
    public let sha256: String

    public init(id: String, name: String, mime: String, size: Int, sha256: String) {
        self.id = id
        self.name = name
        self.mime = mime
        self.size = size
        self.sha256 = sha256
    }

    /// Strict: exactly `{id, name, mime, size, sha256}` with a well-formed id and hash, or nil.
    public init?(_ value: JSONValue) {
        guard let object = value.objectValue, Set(object.keys) == ["id", "name", "mime", "size", "sha256"],
              let id = object["id"]?.stringValue, Self.isID(id),
              let name = object["name"]?.stringValue, !name.isEmpty,
              let mime = object["mime"]?.stringValue, !mime.isEmpty,
              let size = object["size"]?.intValue, size > 0,
              let sha256 = object["sha256"]?.stringValue, Self.isSHA256(sha256)
        else { return nil }
        self.init(id: id, name: name, mime: mime, size: size, sha256: sha256)
    }

    public var json: JSONValue {
        .object(["id": .string(id), "name": .string(name), "mime": .string(mime), "size": .int(Int64(size)), "sha256": .string(sha256)])
    }

    public var isPDF: Bool { mime == "application/pdf" }
    public var isImage: Bool { mime.hasPrefix("image/") }

    /// Do these bytes hash to the digest-covered ``sha256`` (and have the stated size)?
    public func matches(_ data: Data) -> Bool {
        data.count == size && Self.hex(SHA256.hash(data: data)) == sha256
    }

    public static func isID(_ id: String) -> Bool {
        id.count == 25 && id.hasPrefix("da_") && id.dropFirst(3).allSatisfy { $0.isASCII && ($0.isLetter || $0.isNumber || $0 == "_" || $0 == "-") }
    }

    static func isSHA256(_ s: String) -> Bool {
        s.count == 64 && s.allSatisfy { ("0"..."9").contains($0) || ("a"..."f").contains($0) }
    }

    static func hex(_ digest: SHA256.Digest) -> String {
        digest.map { byte in
            let s = String(byte, radix: 16)
            return s.count == 1 ? "0" + s : s
        }.joined()
    }

    /// A draft payload's attachments: `[]` when it has none; nil when `attachments` is present but
    /// is not a list of complete facts (then the app shows the raw value and offers no preview).
    public static func list(in payload: JSONValue) -> [DraftAttachment]? {
        guard let raw = payload["attachments"], !raw.isNull else { return [] }
        guard let items = raw.arrayValue, !items.isEmpty else { return nil }
        var out: [DraftAttachment] = []
        for item in items {
            guard let attachment = DraftAttachment(item) else { return nil }
            out.append(attachment)
        }
        return Set(out.map(\.id)).count == out.count ? out : nil
    }
}

public extension Approval {
    /// The files this email draft carries, in order (empty for every other kind, for a draft
    /// without files, and when the payload's list is not well-formed).
    var emailAttachments: [DraftAttachment] {
        guard kind == .email || kind == .emailReply else { return [] }
        return DraftAttachment.list(in: payload) ?? []
    }
}

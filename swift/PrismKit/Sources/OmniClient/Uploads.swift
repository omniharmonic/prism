import Foundation
import PrismModels
import PrismTransport

extension OmniClient {
    /// The largest picture the server takes (`POST /api/omni/uploads` answers 413 above it).
    public static let uploadMaxBytes = 5 * 1024 * 1024
    /// One message: at most four pictures, 6 MiB together.
    public static let turnMaxAttachments = 4
    public static let turnMaxAttachmentBytes = 6 * 1024 * 1024
    /// The largest document the server takes, and how many one message may carry.
    public static let fileMaxBytes = 25 * 1024 * 1024
    public static let turnMaxFiles = 5
    /// The document extensions the server accepts (its content must agree with the extension).
    public static let documentExtensions: Set<String> = ["pdf", "docx", "xlsx", "pptx", "txt", "md", "markdown", "csv", "json"]

    /// `POST /api/omni/uploads` — one document for a message (PDF, Word, Excel, PowerPoint, plain text,
    /// Markdown, CSV, JSON), streamed from a local file: its bytes are never loaded into memory (the
    /// multipart body is assembled in a temporary file, deleted afterwards).
    ///
    /// The agent reads a document from disk with its file tool; it is not shown to the model, so it
    /// can be sent on any model. `filename` must end in one of ``documentExtensions``: the server
    /// requires the extension AND matching content (415 `unsupported_type` otherwise, also for HTML,
    /// SVG, scripts, executables, archives and documents with macros). 413 `too_large` over 25 MiB
    /// (refused here before anything is read).
    public func uploadFile(at fileURL: URL, filename: String) async throws -> OmniUpload {
        guard fileURL.isFileURL, let size = (try? FileManager.default.attributesOfItem(atPath: fileURL.path))?[.size] as? Int else {
            throw PrismError.invalidRequest("the file can't be read")
        }
        guard size > 0 else { throw PrismError.invalidRequest("the file is empty") }
        guard size <= Self.fileMaxBytes else { throw PrismError.invalidRequest("the file is larger than 25 MB") }
        let boundary = "OmniBoundary-" + UUID().uuidString
        let head = Data("--\(boundary)\r\nContent-Disposition: form-data; name=\"file\"; filename=\"\(Self.safeUploadName(filename, fallback: "file"))\"\r\nContent-Type: application/octet-stream\r\n\r\n".utf8)
        let body = FileManager.default.temporaryDirectory.appendingPathComponent("omni-upload-\(UUID().uuidString).multipart")
        defer { try? FileManager.default.removeItem(at: body) }
        do {
            try Self.writeMultipart(to: body, head: head, source: fileURL, tail: Data("\r\n--\(boundary)--\r\n".utf8))
        } catch {
            throw PrismError.invalidRequest("the file can't be read")
        }
        var request = PrismRequest(method: "POST", path: "\(Self.base)/uploads", timeout: 300, contentType: "multipart/form-data; boundary=\(boundary)")
        request.bodyFileURL = body
        return try await transport.send(request)
    }

    /// head + the source file (copied in 1 MB pieces) + tail, into `url`.
    private static func writeMultipart(to url: URL, head: Data, source: URL, tail: Data) throws {
        guard FileManager.default.createFile(atPath: url.path, contents: head, attributes: [.posixPermissions: 0o600]) else { throw CocoaError(.fileWriteUnknown) }
        let out = try FileHandle(forWritingTo: url)
        defer { try? out.close() }
        try out.seekToEnd()
        let input = try FileHandle(forReadingFrom: source)
        defer { try? input.close() }
        while let chunk = try input.read(upToCount: 1 << 20), !chunk.isEmpty { try out.write(contentsOf: chunk) }
        try out.write(contentsOf: tail)
    }

    /// `POST /api/omni/uploads` — one picture for a message, sent as `multipart/form-data`.
    ///
    /// The server reads the type from the bytes (PNG, JPEG, WebP or GIF; anything else is a 415
    /// `unsupported_type`) and stores the file under its own id, never under `filename`. Errors:
    /// `too_large` (413, over 5 MiB — refused here before sending), `too_many_uploads` (429, more
    /// than two at once). The returned id goes into ``startTurn(threadID:text:noteIDs:spoken:attachmentIDs:idempotencyKey:)``
    /// or `NewThread.attachmentIds`; an upload never sent is deleted by the server after 24 hours.
    public func uploadImage(_ data: Data, filename: String) async throws -> OmniUpload {
        guard !data.isEmpty else { throw PrismError.invalidRequest("the picture is empty") }
        guard data.count <= Self.uploadMaxBytes else { throw PrismError.invalidRequest("the picture is larger than 5 MB") }
        let boundary = "OmniBoundary-" + UUID().uuidString
        var body = Data("--\(boundary)\r\nContent-Disposition: form-data; name=\"file\"; filename=\"\(Self.safeUploadName(filename))\"\r\nContent-Type: application/octet-stream\r\n\r\n".utf8)
        body.append(data)
        body.append(Data("\r\n--\(boundary)--\r\n".utf8))
        let request = PrismRequest(method: "POST", path: "\(Self.base)/uploads", body: body, timeout: 120, contentType: "multipart/form-data; boundary=\(boundary)")
        return try await transport.send(request)
    }

    /// `GET /api/omni/uploads/:id` — the picture's bytes (for a thumbnail). The bearer is required, so this
    /// is the only way to load one. A 404 means it was removed or has expired.
    public func upload(id: String) async throws -> Data {
        guard Self.isUploadID(id) else { throw PrismError.invalidRequest("upload id refused") }
        var request = PrismRequest.get("\(Self.base)/uploads/\(id)")
        request.maxResponseBytes = Self.uploadMaxBytes
        return try await transport.send(request).body
    }

    /// `DELETE /api/omni/uploads/:id` — remove an upload that was not sent. 409 `attached` once it
    /// belongs to a message; 404 when it is already gone.
    public func deleteUpload(id: String) async throws {
        guard Self.isUploadID(id) else { throw PrismError.invalidRequest("upload id refused") }
        struct Answer: Decodable { let ok: Bool }
        let _: Answer = try await transport.send(PrismRequest(method: "DELETE", path: "\(Self.base)/uploads/\(id)"))
    }

    /// `u_` followed by exactly 22 characters of `A–Z a–z 0–9 _ -` (the server's id shape).
    public static func isUploadID(_ id: String) -> Bool {
        let bytes = Array(id.utf8)
        guard bytes.count == 24, bytes[0] == 0x75, bytes[1] == 0x5F else { return false }
        return bytes[2...].allSatisfy { c in
            (c >= 0x30 && c <= 0x39) || (c >= 0x41 && c <= 0x5A) || (c >= 0x61 && c <= 0x7A) || c == 0x5F || c == 0x2D
        }
    }

    /// A file name safe inside a quoted Content-Disposition parameter: no path, quotes, backslashes
    /// or control characters, at most 120 characters. The server sanitises it again.
    static func safeUploadName(_ name: String, fallback: String = "image.jpg") -> String {
        let base = name.split(whereSeparator: { $0 == "/" || $0 == "\\" }).last.map(String.init) ?? ""
        let kept = String(String.UnicodeScalarView(base.unicodeScalars.filter { $0.value >= 0x20 && $0.value != 0x7F && $0 != "\"" && $0 != "\\" }))
        let cut = String(kept.prefix(120)).trimmingCharacters(in: .whitespaces)
        return cut.isEmpty ? fallback : cut
    }
}

import Foundation
import PrismModels
import PrismTransport

public extension OmniClient {
    /// What this build tells the server it can do (`X-Omni-Features`, comma-separated). The server
    /// refuses to approve an email draft with files (`409 update_app`) for a build that does not say
    /// `email-attachments`: a person must be able to open each file before Approve.
    /// `comms-drafts`: this build shows a Comms reply draft's conversation (who, which service, the
    /// last messages) on its card, so the server lets it approve one (iMessage, SMS, any chat
    /// drafted from Comms); without it the answer is `409 approve_in_comms`.
    /// `new-conversation`: this build shows a draft that STARTS an iMessage/SMS conversation with the
    /// name the server knows for the address, the address in full and what the service will do;
    /// without it the answer is `409 update_app`.
    static let features = "email-attachments,comms-drafts,new-conversation"

    /// The most a draft's files can be together (the server's cap), plus room for nothing else.
    static let draftAttachmentMaxBytes = 18_000_000
    /// The most files one email draft can carry (the server's cap).
    static let draftAttachmentMaxCount = 5

    /// `GET /api/omni/approvals/:id/attachments/:attachmentId` — the server's own copy of one
    /// file of an email draft: the bytes that would be sent.
    ///
    /// The answer is checked HERE against `attachment.sha256` and `size`, which the approval's
    /// digest covers: bytes that do not hash to it are never returned
    /// (``OmniError/localDigestMismatch(approvalId:)``), so what a person previews is what he
    /// approves. `attachment` must be one of `approval.emailAttachments`. 404 once the draft was
    /// sent or discarded (its files are deleted then); 409 `target_changed` when the server's
    /// copy is no longer the approved bytes.
    func approvalAttachment(approval: Approval, attachment: DraftAttachment) async throws -> Data {
        guard approval.emailAttachments.contains(attachment), DraftAttachment.isID(attachment.id) else {
            throw PrismError.invalidRequest("that file is not part of this draft")
        }
        guard attachment.size <= Self.draftAttachmentMaxBytes else { throw PrismError.invalidRequest("the attachment is too large to open") }
        var request = PrismRequest.get("\(Self.base)/approvals/\(try Self.segment(approval.id))/attachments/\(attachment.id)")
        request.maxResponseBytes = Self.draftAttachmentMaxBytes
        request.timeout = 120
        let data = try await transport.send(request).body
        guard attachment.matches(data) else { throw OmniError.localDigestMismatch(approvalId: approval.id) }
        return data
    }
}

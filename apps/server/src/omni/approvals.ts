/**
 * The approval gate (integration-contract.md § 6). INVARIANT: the model can only
 * PROPOSE; an outward action happens only after a human decision from a signed-in
 * session or device, bound to the exact payload the person saw (its digest).
 *
 *  - Propose: Hermes' `omni-bridge` plugin posts `{kind, payload}` to the loopback
 *    hook (service token). The payload is validated per kind, canonicalised and
 *    hashed; it is stored IN FULL (the app shows it untruncated). Nothing is sent.
 *  - Edit: a human replaces the payload → a NEW approval (new digest); the old one
 *    becomes `revised`.
 *  - Decide: `send` needs the current digest (a stale screen is refused), a human
 *    origin and an Idempotency-Key; the approval is CLAIMED (`approved`) atomically,
 *    so two taps can never execute twice. Execution goes ONLY through Prism's existing
 *    guarded executors (live actions, behind ACTIONS_*_ENABLED) — this module has no
 *    sender of its own. A disabled executor leaves the approval `pending` and answers
 *    `executor_disabled`.
 *
 * KIND `command` is different in one way: it is not a draft to send but ONE TOOL CALL of
 * a Hermes turn that the `omni-bridge` plugin paused (a shell command that would reach the
 * network, a write outside the workspace, a scheduled job…). Nothing here executes it.
 * `send` = "Approve once": the approval becomes `approved`, the plugin — which is holding
 * that exact call and polls the hook — lets it run, then reports how it ended (`sent` =
 * it ran, `failed` = it ran and failed). Deny, expiry and the end of the turn all leave
 * the call un-run. It cannot be edited: the person approves the call as written or not at all.
 *
 * KIND `action` fills the gap between the two: an outward action that has no draft kind of
 * its own (a booking page's Confirm, a web form, a sign-up). The proposer describes it
 * exactly — what, whom it reaches, the steps with every value it will enter — and names the
 * guard permissions it needs. Approving it any time before it expires starts a NEW turn in
 * its thread that carries the approved text (action-approvals.ts); while that turn runs the
 * approval is `approved` and the omni-bridge guard lets exactly the named permissions through
 * without asking again. The turn's end closes it (`sent` = the turn finished, `failed` = it
 * did not). Nothing here acts on the web: Hermes does, under the guard.
 */
import { createHash } from "node:crypto";
import { db } from "../db";
import { config } from "../config";
import { newId } from "./store";
import { omniConfig } from "./config";
import { rsvpArgs } from "../actions/calendar";
import { buildReply } from "../actions/email";
import { protonSendConfigured } from "./proton-send";
import { tweetSendConfigured } from "./tweet-send";
import { commsSendEnabled } from "../comms/send-policy";

/** A Comms reply draft: a `message` bound to a Comms thread (comms/omni.ts). Sent only through the
 *  comms send path, and only while Omni in Comms is on. */
const commsDraft = (kind: string, payload: Record<string, unknown> | undefined): boolean =>
  kind === "message" && typeof payload?.commsThreadId === "string" && payload.commsThreadId.length > 0;
/** A new-conversation draft (comms/omni-new-conversation.ts): sent only through the Comms
 *  "new conversation" route; its switch is injected (that module imports this one). */
const newConversationDraft = (kind: string, payload: Record<string, unknown> | undefined): boolean =>
  kind === "message" && payload?.newConversation !== undefined && payload.newConversation !== null;
let newConversationOn: () => boolean = () => false;
export function setNewConversationSwitch(fn: () => boolean): void {
  newConversationOn = fn;
}
/** Display only, beside a new-conversation draft: what the service will do (injected likewise). */
let newConversationNote: (payload: Record<string, unknown>) => string | null = () => null;
export function setNewConversationNote(fn: (payload: Record<string, unknown>) => string | null): void {
  newConversationNote = fn;
}
const commsOmniOn = (): boolean => config.commsEnabled && config.commsOmniEnabled && omniConfig.enabled();

export const APPROVAL_KINDS = ["email", "email-reply", "message", "calendar-rsvp", "calendar-invite", "tweet", "wallet-proposal", "action", "command", "device-sign-in"] as const;
/** Kinds only Prism itself creates (never proposable through the hook, never editable). */
export const SERVER_ONLY_KINDS: readonly string[] = ["device-sign-in"];
export type ApprovalKind = (typeof APPROVAL_KINDS)[number];
export type ApprovalStatus = "pending" | "approved" | "sent" | "failed" | "unknown" | "expired" | "cancelled" | "revised";

export class ApprovalInputError extends Error {}

const MAX_PAYLOAD_BYTES = 256 * 1024;
const MAX_COMMAND_INPUT_BYTES = 64 * 1024;
const MAX_SUMMARY = 300;
const GRANT_RE = /^[a-z][a-z0-9-]*(\.[a-z0-9-]+)+$/;

/** Stable JSON: object keys sorted at every depth (the digest must not depend on key order). */
export function canonicalJson(v: unknown): string {
  if (v === null || typeof v !== "object") return JSON.stringify(v);
  if (Array.isArray(v)) return `[${v.map(canonicalJson).join(",")}]`;
  const o = v as Record<string, unknown>;
  return `{${Object.keys(o)
    .filter((k) => o[k] !== undefined)
    .sort()
    .map((k) => `${JSON.stringify(k)}:${canonicalJson(o[k])}`)
    .join(",")}}`;
}
/** The digest the app must echo back: SHA-256 (hex) of `{"kind":…,"payload":…}` canonical JSON. */
export const approvalDigest = (kind: string, payload: unknown): string =>
  createHash("sha256").update(canonicalJson({ kind, payload }), "utf8").digest("hex");

const str = (v: unknown, field: string, max: number, required = true): string | undefined => {
  if (v === undefined || v === null || v === "") {
    if (required) throw new ApprovalInputError(`${field}: required`);
    return undefined;
  }
  if (typeof v !== "string") throw new ApprovalInputError(`${field}: must be a string`);
  if (v.length > max) throw new ApprovalInputError(`${field}: too long`);
  return v;
};
const strList = (v: unknown, field: string, max: number, required = false): string[] | undefined => {
  if (v === undefined || v === null) {
    if (required) throw new ApprovalInputError(`${field}: required`);
    return undefined;
  }
  if (!Array.isArray(v) || v.some((x) => typeof x !== "string" || x.length > 320) || v.length > max) throw new ApprovalInputError(`${field}: a list of at most ${max} strings`);
  if (required && v.length === 0) throw new ApprovalInputError(`${field}: at least one entry`);
  return v as string[];
};
const bool = (v: unknown, field: string): boolean | undefined => {
  if (v === undefined || v === null) return undefined;
  if (typeof v !== "boolean") throw new ApprovalInputError(`${field}: must be true or false`);
  return v;
};
const pick = (o: Record<string, unknown>): Record<string, unknown> => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined));
/**
 * An email draft's attachments as the caller named them: each by ID ONLY (a staged copy `da_…`, or an upload
 * `u_…`), as a string or as an object with an `id`. Everything else an entry carries (name, size, sha256…) is
 * DROPPED here: the stored facts are derived from Prism's own copy of the bytes when the draft is created
 * (reply-context.ts → draft-attachments.ts `bindDraftAttachments`), never taken from a proposer or an edit.
 */
const attachmentRefs = (v: unknown): Array<{ id: string }> | undefined => {
  if (v === undefined || v === null) return undefined;
  if (!Array.isArray(v) || v.length > 5) throw new ApprovalInputError("attachments: a list of at most 5 attachments");
  const ids = v.map((x) => (typeof x === "string" ? x : x && typeof x === "object" && !Array.isArray(x) ? (x as Record<string, unknown>).id : undefined));
  if (ids.some((id) => typeof id !== "string" || !/^(da|u)_[A-Za-z0-9_-]{22}$/.test(id))) throw new ApprovalInputError("attachments: each one is named by its id (a staged attachment da_… or an upload u_…)");
  if (new Set(ids).size !== ids.length) throw new ApprovalInputError("attachments: the same attachment is listed twice");
  return ids.length ? (ids as string[]).map((id) => ({ id })) : undefined;
};

/**
 * Shape check per kind (the executor validates again, strictly, at send time). Only the
 * listed fields survive — an extra key the app never displayed cannot ride along.
 */
export function validatePayload(kind: unknown, raw: unknown): { kind: ApprovalKind; payload: Record<string, unknown> } {
  if (typeof kind !== "string" || !(APPROVAL_KINDS as readonly string[]).includes(kind)) throw new ApprovalInputError(`kind: one of ${APPROVAL_KINDS.join(", ")}`);
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new ApprovalInputError("payload: an object is required");
  const b = raw as Record<string, unknown>;
  let payload: Record<string, unknown>;
  switch (kind as ApprovalKind) {
    case "email":
      payload = pick({ to: strList(b.to, "to", 20, true), cc: strList(b.cc, "cc", 20), subject: str(b.subject, "subject", 998), body: str(b.body, "body", 200_000), attachments: attachmentRefs(b.attachments) });
      break;
    case "email-reply":
      // subject / inReplyTo / references are NOT taken from the proposer: Prism resolves them
      // from the note (applyReplyContext) before storing, so the card shows them and the
      // send is bound to them.
      payload = pick({ noteId: str(b.noteId, "noteId", 200), expectTo: strList(b.expectTo, "expectTo", 20, true), cc: strList(b.cc, "cc", 20), body: str(b.body, "body", 200_000), attachments: attachmentRefs(b.attachments) });
      break;
    case "message": {
      // A Comms reply draft names its conversation (`commsThreadId`); Prism then fills / checks the
      // room from that thread before the draft is stored (comms/omni.ts withCommsDraftContext).
      const commsThreadId = str(b.commsThreadId, "commsThreadId", 200, false);
      // A forum draft keeps its topic (fix round 1, I-1): Prism re-checks it in withCommsDraftContext.
      // A draft may carry one Omni/Media picture or video, named by id only; the facts are bound from
      // the file's bytes in bindDraftMedia (comms/omni-media.ts). `body` may be absent only with media.
      const mediaIn = b.media === undefined || b.media === null ? undefined : (b.media as Record<string, unknown>);
      if (mediaIn !== undefined && (typeof mediaIn !== "object" || Array.isArray(mediaIn))) throw new ApprovalInputError("media: must be an object");
      if (mediaIn && !commsThreadId) throw new ApprovalInputError("media: only a Comms reply draft can carry media");
      const mediaId = mediaIn ? str(mediaIn.attachmentId, "media.attachmentId", 40) : undefined;
      if (mediaId !== undefined && !/^a_[A-Za-z0-9_-]{22}$/.test(mediaId)) throw new ApprovalInputError("media.attachmentId: an attachment id (a_...)");
      // A NEW iMessage/SMS conversation names an address instead of a conversation; Prism normalises it,
      // fixes the service and looks the name up before the draft is stored (comms/omni-new-conversation.ts).
      if (b.newConversation !== undefined && b.newConversation !== null) {
        const n = b.newConversation as Record<string, unknown>;
        if (typeof n !== "object" || Array.isArray(n)) throw new ApprovalInputError("newConversation: an object {handle, network}");
        payload = pick({
          newConversation: pick({ handle: str(n.handle, "newConversation.handle", 320), network: str(n.network, "newConversation.network", 16, false) }),
          body: str(b.body, "body", 60_000), roomId: str(b.roomId, "roomId", 255, false), commsThreadId, media: mediaIn,
        });
        break;
      }
      payload = pick({ roomId: str(b.roomId, "roomId", 255, !commsThreadId), body: str(b.body, "body", 60_000, mediaId === undefined), commsThreadId,
        commsTopicId: commsThreadId ? str(b.commsTopicId, "commsTopicId", 64, false) : undefined,
        media: mediaId ? { attachmentId: mediaId } : undefined });
      break;
    }
    case "calendar-rsvp":
      payload = { eventId: str(b.eventId, "eventId", 1024), response: str(b.response, "response", 16) };
      try { rsvpArgs("validation@example.invalid", payload.eventId as string, payload.response as string); }
      catch { throw new ApprovalInputError("calendar-rsvp: valid eventId and accepted, declined or tentative response required"); }
      break;
    case "calendar-invite":
      payload = pick({
        title: str(b.title, "title", 1024),
        start: str(b.start, "start", 64),
        end: str(b.end, "end", 64),
        attendees: strList(b.attendees, "attendees", 50),
        location: str(b.location, "location", 1024, false),
        description: str(b.description, "description", 8192, false),
        withMeet: bool(b.withMeet, "withMeet"),
      });
      break;
    case "tweet":
      payload = pick({ text: str(b.text, "text", 4000) });
      break;
    case "wallet-proposal":
      payload = pick({
        to: str(b.to, "to", 100),
        amount: str(b.amount, "amount", 64),
        token: str(b.token, "token", 32, false),
        chain: str(b.chain, "chain", 32),
        purpose: str(b.purpose, "purpose", 1000),
      });
      break;
    case "device-sign-in":
      // A new app asking to sign in as the owner while he already has a device (review
      // R2-1). Created by Prism's device-authorization route, never by a proposer. The
      // label is the CLIENT's claim; the redirect target is server-validated.
      payload = pick({
        clientId: str(b.clientId, "clientId", 100),
        label: str(b.label, "label", 200),
        redirectUri: str(b.redirectUri, "redirectUri", 2000),
        requestedAt: str(b.requestedAt, "requestedAt", 64),
        matchCode: str(b.matchCode, "matchCode", 16),
        ipHint: str(b.ipHint, "ipHint", 64, false),
        userAgentHint: str(b.userAgentHint, "userAgentHint", 200, false),
      });
      break;
    case "action": {
      // grants: the guard rule ids the resumed turn may use without asking (the plugin checks each
      // is grantable and adds `permissions`, their titles, for the card). Prism only checks shape.
      const grants = strList(b.grants, "grants", 20);
      if (grants?.some((g) => !GRANT_RE.test(g))) throw new ApprovalInputError("grants: guard rule ids (e.g. tool.browser-act)");
      payload = pick({
        title: str(b.title, "title", MAX_SUMMARY),
        reaches: str(b.reaches, "reaches", 1000),
        url: str(b.url, "url", 2000, false),
        steps: str(b.steps, "steps", 20_000),
        grants: grants?.length ? grants : undefined,
        permissions: strList(b.permissions, "permissions", 20),
      });
      break;
    }
    case "command": {
      // One paused tool call, exactly as it would run. A shell command carries `command`
      // (+ where); any other tool its whole `input`. Neither is ever shortened: what is
      // approved is what the digest covers.
      const input = b.input;
      if (input !== undefined && (input === null || typeof input !== "object" || Array.isArray(input))) throw new ApprovalInputError("input: an object");
      if (input !== undefined && Buffer.byteLength(canonicalJson(input), "utf8") > MAX_COMMAND_INPUT_BYTES) throw new ApprovalInputError("input: too large to review");
      const command = str(b.command, "command", 100_000, false);
      if (command === undefined && input === undefined) throw new ApprovalInputError("command or input: required");
      const origin = str(b.origin, "origin", 20, false);
      if (origin !== undefined && !["subagent", "cron"].includes(origin)) throw new ApprovalInputError("origin: subagent | cron");
      payload = pick({
        tool: str(b.tool, "tool", 200),
        command,
        cwd: str(b.cwd, "cwd", 2000, false),
        input: input as Record<string, unknown> | undefined,
        reason: str(b.reason, "reason", 1000),
        rule: str(b.rule, "rule", 100),
        title: str(b.title, "title", 300, false),
        origin,
      });
      break;
    }
  }
  // Files are for email drafts only. Any other draft that names some is refused, never stored without them.
  if (kind !== "email" && kind !== "email-reply" && kind !== "command" && kind !== "device-sign-in" && b.attachments !== undefined && b.attachments !== null) {
    throw new ApprovalInputError("attachments: only an email or an email reply can carry attachments");
  }
  if (Buffer.byteLength(JSON.stringify(payload), "utf8") > MAX_PAYLOAD_BYTES) throw new ApprovalInputError("payload: too large");
  return { kind: kind as ApprovalKind, payload };
}

/**
 * One door (review S6): a reply's subject and threading headers are fixed when it is
 * PROPOSED, from the stored email note, and become part of the payload (shown on the card,
 * covered by the digest, passed to the sender explicitly). Editing the note after approval
 * cannot change what is sent. Throws ApprovalInputError when the note cannot be threaded.
 */
export function applyReplyContext(payload: Record<string, unknown>, note: { tags?: string[] | null; metadata?: Record<string, unknown> | null } | null, self: string): Record<string, unknown> {
  if (!note || !(note.tags ?? []).includes("email") || typeof note.metadata?.messageId !== "string") throw new ApprovalInputError("noteId: not a stored email message this reply can thread to");
  let r;
  try {
    r = buildReply(note.metadata as Parameters<typeof buildReply>[0], self);
  } catch {
    throw new ApprovalInputError("noteId: the stored message cannot be replied to (no usable Message-ID or address)");
  }
  return { ...payload, subject: r.subject, inReplyTo: r.inReplyTo, references: r.references.join(" ") };
}

export interface Approval {
  id: string;
  threadId: string | null;
  kind: ApprovalKind;
  payload: Record<string, unknown>;
  digest: string;
  summary: string | null;
  status: ApprovalStatus;
  createdAt: number;
  expiresAt: number;
  decidedAt: number | null;
  decidedVia: string | null;
  result: Record<string, unknown> | null;
  supersededBy: string | null;
  revises: string | null;
}
type Raw = {
  id: string; owner_email: string; thread_id: string | null; kind: string; payload_hash: string; payload: string; summary: string | null;
  status: string; created_at: number; expires_at: number; decided_at: number | null; decided_via: string | null; decided_device: string | null;
  idem_key: string | null; result: string | null; superseded_by: string | null; revises: string | null;
};
const toApproval = (r: Raw): Approval => ({
  id: r.id, threadId: r.thread_id, kind: r.kind as ApprovalKind, payload: JSON.parse(r.payload) as Record<string, unknown>, digest: r.payload_hash,
  summary: r.summary, status: r.status as ApprovalStatus, createdAt: r.created_at, expiresAt: r.expires_at, decidedAt: r.decided_at,
  decidedVia: r.decided_via, result: r.result ? (JSON.parse(r.result) as Record<string, unknown>) : null, supersededBy: r.superseded_by, revises: r.revises,
});

const q = {
  ins: db.prepare(
    "INSERT INTO omni_approvals (id, owner_email, thread_id, kind, payload_hash, payload, summary, status, created_at, expires_at, revises) VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?)",
  ),
  get: db.prepare("SELECT * FROM omni_approvals WHERE id = ? AND owner_email = ?"),
  list: db.prepare("SELECT * FROM omni_approvals WHERE owner_email = ? ORDER BY created_at DESC LIMIT ?"),
  listStatus: db.prepare("SELECT * FROM omni_approvals WHERE owner_email = ? AND status = ? ORDER BY created_at DESC LIMIT ?"),
  byThread: db.prepare("SELECT * FROM omni_approvals WHERE thread_id = ? ORDER BY created_at DESC LIMIT 50"),
  expire: db.prepare("UPDATE omni_approvals SET status = 'expired', decided_at = ? WHERE status = 'pending' AND expires_at <= ?"),
  claim: db.prepare(
    "UPDATE omni_approvals SET status = 'approved', decided_at = ?, decided_via = ?, decided_device = ?, idem_key = ? WHERE id = ? AND status = 'pending' AND payload_hash = ? AND expires_at > ?",
  ),
  unclaim: db.prepare("UPDATE omni_approvals SET status = 'pending', decided_at = NULL, decided_via = NULL, decided_device = NULL, idem_key = NULL WHERE id = ? AND status = 'approved'"),
  finish: db.prepare("UPDATE omni_approvals SET status = ?, result = ? WHERE id = ? AND status = 'approved'"),
  note: db.prepare("UPDATE omni_approvals SET result = ? WHERE id = ? AND status = 'approved'"),
  approvedActions: db.prepare("SELECT * FROM omni_approvals WHERE thread_id = ? AND kind = 'action' AND status = 'approved' ORDER BY decided_at ASC"),
  close: db.prepare("UPDATE omni_approvals SET status = ?, decided_at = ?, decided_via = ?, decided_device = ?, idem_key = ?, superseded_by = ? WHERE id = ? AND status = 'pending'"),
  attachThread: db.prepare("UPDATE omni_approvals SET thread_id = ? WHERE id = ? AND thread_id IS NULL"),
  pendingCommands: db.prepare("SELECT * FROM omni_approvals WHERE thread_id = ? AND kind = 'command' AND status = 'pending' AND created_at >= ?"),
  staleCommands: db.prepare("UPDATE omni_approvals SET status = 'unknown', result = ? WHERE kind = 'command' AND status = 'approved' AND decided_at <= ?"),
  // An approved action whose turn never ended in our books (the server restarted under it): after
  // the same window it stops granting anything and reads `unknown` — it may have acted.
  staleActions: db.prepare("UPDATE omni_approvals SET status = 'unknown', result = ? WHERE kind = 'action' AND status = 'approved' AND decided_at <= ?"),
};

// ── a Comms reply draft changed (one place: every write below goes through `changed`) ─────────
//
// Comms cannot read Omni's event stream (client scope) and gets no Omni push, so it learns that a
// draft of one of its conversations appeared or changed state only from its own stream. EVERY
// function below that writes an approval row reports the row through `changed`; comms/omni.ts turns
// a Comms draft's change into `thread.updated {reason:"omni"}` for its conversation. A new way to
// change an approval's state belongs in this file and must call `changed` too.

let draftChangeListener: (commsThreadId: string) => void = () => {};
/** comms/omni.ts: called with a Comms draft's `commsThreadId` after its row was written. */
export function setCommsDraftChangeListener(fn: ((commsThreadId: string) => void) | null): void {
  draftChangeListener = fn ?? (() => {});
}
const commsThreadOfStmt = db.prepare("SELECT json_extract(payload, '$.commsThreadId') AS t FROM omni_approvals WHERE id = ? AND kind = 'message'");
const expiringCommsStmt = db.prepare(
  "SELECT DISTINCT json_extract(payload, '$.commsThreadId') AS t FROM omni_approvals WHERE status = 'pending' AND expires_at <= ? AND kind = 'message' AND json_extract(payload, '$.commsThreadId') IS NOT NULL");
function announce(commsThreadId: unknown): void {
  if (typeof commsThreadId !== "string" || !commsThreadId) return;
  try {
    draftChangeListener(commsThreadId);
  } catch (e) {
    // Telling Comms is never allowed to undo or fail the write that already happened.
    console.error("omni: comms draft change not announced", (e as Error)?.name ?? "error");
  }
}
/** The approval row `id` was just written (created, claimed, put back, finished or closed). */
function changed(id: string): void {
  announce((commsThreadOfStmt.get(id) as { t: unknown } | undefined)?.t);
}

export function createApproval(o: { owner: string; threadId: string | null; kind: ApprovalKind; payload: Record<string, unknown>; summary?: string | null; ttlMs: number; revises?: string | null }): Approval {
  const id = newId("apr");
  const now = Date.now();
  const summary = typeof o.summary === "string" ? o.summary.replace(/[\r\n]+/g, " ").slice(0, MAX_SUMMARY) : null;
  q.ins.run(id, o.owner, o.threadId, o.kind, approvalDigest(o.kind, o.payload), JSON.stringify(o.payload), summary, now, now + o.ttlMs, o.revises ?? null);
  changed(id);
  return getApproval(o.owner, id)!;
}
/** Expire overdue pending approvals (lazy: called before every read/decision). An approved
 *  command whose call never reported back (Hermes died mid-call) becomes `unknown`. */
export const expireApprovals = (): number => {
  q.staleCommands.run(JSON.stringify({ error: "no_report", executor: "hermes-turn" }), Date.now() - COMMAND_REPORT_MS);
  q.staleActions.run(JSON.stringify({ error: "turn_lost", executor: "hermes-action-turn" }), Date.now() - COMMAND_REPORT_MS);
  const now = Date.now();
  // Read before the bulk write: afterwards the rows no longer say which ones just expired.
  const threads = (expiringCommsStmt.all(now) as Array<{ t: unknown }>).map((r) => r.t);
  const n = q.expire.run(now, now).changes;
  if (n) for (const t of threads) announce(t);
  return n;
};
/** How long an approved command may run before the lack of a report means "unknown". */
const COMMAND_REPORT_MS = 2 * 60 * 60_000;
/** The command approvals a turn left pending (asked since `sinceMs`, not by a cron job). */
export function pendingTurnCommands(threadId: string, sinceMs: number): Approval[] {
  return (q.pendingCommands.all(threadId, sinceMs) as Raw[]).map(toApproval).filter((a) => a.payload.origin !== "cron");
}
export function getApproval(owner: string, id: string): Approval | null {
  const r = q.get.get(id, owner) as Raw | undefined;
  return r ? toApproval(r) : null;
}
export function rawIdemKey(owner: string, id: string): string | null {
  return ((q.get.get(id, owner) as Raw | undefined)?.idem_key) ?? null;
}
export function listApprovals(owner: string, status: ApprovalStatus | null, limit = 100): Approval[] {
  const rows = (status ? q.listStatus.all(owner, status, limit) : q.list.all(owner, limit)) as Raw[];
  return rows.map(toApproval);
}
export const threadApprovals = (threadId: string): Approval[] => (q.byThread.all(threadId) as Raw[]).map(toApproval);
/** Claim for execution: only a pending, unexpired approval whose digest matches. */
/** After a single-row write: report it when a row actually changed. */
const wrote = (id: string, changes: number): boolean => {
  if (changes > 0) changed(id);
  return changes > 0;
};
export const claimApproval = (id: string, digest: string, via: string, device: string | null, key: string): boolean =>
  wrote(id, q.claim.run(Date.now(), via, device, key, id, digest, Date.now()).changes);
/** Put a claimed approval back (the executor provably did nothing — e.g. disabled). */
export const unclaimApproval = (id: string): void => void wrote(id, q.unclaim.run(id).changes);
export const finishApproval = (id: string, status: "sent" | "failed" | "unknown", result: Record<string, unknown>): void =>
  void wrote(id, q.finish.run(status, JSON.stringify(result), id).changes);
/** Record progress on a claimed (still `approved`) approval, e.g. the turn an action runs in. */
export const noteApprovalResult = (id: string, result: Record<string, unknown>): boolean => q.note.run(JSON.stringify(result), id).changes > 0;
/** A thread's approved actions, oldest decision first (action-approvals.ts). */
export const approvedThreadActions = (threadId: string): Approval[] => (q.approvedActions.all(threadId) as Raw[]).map(toApproval);
export const closeApproval = (id: string, status: "cancelled" | "revised", via: string, device: string | null, key: string | null, supersededBy: string | null = null): boolean =>
  wrote(id, q.close.run(status, Date.now(), via, device, key, supersededBy, id).changes);

/** Give a chat-less approval its own chat (lone-approval.ts). Never moves one that has a chat. */
export const attachApprovalThread = (id: string, threadId: string): boolean => q.attachThread.run(threadId, id).changes > 0;

/** The wire shape (the full payload: the app must show it untruncated). */
export function approvalView(a: Approval): Record<string, unknown> {
  return {
    id: a.id,
    threadId: a.threadId,
    kind: a.kind,
    payload: a.payload,
    digest: a.digest,
    summary: a.summary,
    status: a.status,
    createdAt: new Date(a.createdAt).toISOString(),
    expiresAt: new Date(a.expiresAt).toISOString(),
    decidedAt: a.decidedAt ? new Date(a.decidedAt).toISOString() : null,
    decidedVia: a.decidedVia,
    result: a.result,
    supersededBy: a.supersededBy,
    revises: a.revises,
    executor: executorFor(a.kind, a.payload),
    originalRecipients: recipientsLookup(a),
    // Display only: the room's readable name ("Sam on WhatsApp"); payload + digest untouched.
    ...(a.kind === "message" ? { roomLabel: approvalRoomLabel(a) } : {}),
    // A new-conversation draft: what the service will actually do, in words (display only).
    ...(newConversationDraft(a.kind, a.payload) ? { serviceNote: newConversationNote(a.payload) } : {}),
    // The earlier drafts the agent withdrew in favour of this one, and why (omni/supersede.ts).
    ...replacesOf(a.id),
    // A pending Comms reply draft shows where it lands (see DraftConversation).
    ...(a.kind === "message" && a.status === "pending" && typeof a.payload?.commsThreadId === "string" ? { conversation: safeConversation(a) } : {}),
  };
}

const replacedStmt = db.prepare(
  `SELECT a.id AS id, a.summary AS summary, a.kind AS kind,
     (SELECT u.error FROM omni_audit u WHERE u.approval_id = a.id AND u.action = 'approval.withdraw' ORDER BY u.id DESC LIMIT 1) AS note
   FROM omni_approvals a WHERE a.superseded_by = ? AND a.decided_via = 'agent-superseded' ORDER BY a.created_at LIMIT 5`);
function replacesOf(id: string): { replaces?: Array<{ id: string; kind: string; summary: string | null; reason: string | null }> } {
  const rows = replacedStmt.all(id) as Array<{ id: string; summary: string | null; kind: string; note: string | null }>;
  if (!rows.length) return {};
  // The audit note is "replaced by <id>[: <reason>]"; only the agent's reason is shown.
  return { replaces: rows.map((r) => ({ id: r.id, kind: r.kind, summary: r.summary, reason: r.note?.includes(": ") ? r.note.slice(r.note.indexOf(": ") + 2) : null })) };
}

function safeConversation(a: Approval): DraftConversation | null {
  try {
    return conversationLookup(a);
  } catch {
    return null; // context is a nicety; the draft still lists
  }
}

/** A Matrix room's readable name, for display beside its id (omni/room-labels.ts fills it). */
export interface RoomLabel {
  title: string;
  /** Lowercased platform slug (`whatsapp`, `telegram`, …), or null when the source names none. */
  platform: string | null;
  /** "<title> on <Platform>", or just the title. */
  label: string;
  /** The Comms thread this room is a conversation of, when Comms knows it (the app's "Open in
   *  Comms"). Display only: never part of the payload or its digest. Absent otherwise. */
  commsThreadId?: string;
}
let roomLabelLookup: (roomId: string) => RoomLabel | null = () => null;
export function setApprovalRoomLabelLookup(fn: (roomId: string) => RoomLabel | null): void {
  roomLabelLookup = fn;
}
/** The label of a `message` draft's room, or null (unknown room, other kind, cold cache). */
export function approvalRoomLabel(a: Pick<Approval, "kind" | "payload">): RoomLabel | null {
  const roomId = a.kind === "message" ? a.payload?.roomId : undefined;
  return typeof roomId === "string" ? roomLabelLookup(roomId) : null;
}

/**
 * The conversation a Comms reply draft goes into, for the app that shows it before Approve: who,
 * which service, a masked handle and the last few messages (comms/omni.ts fills it). Display only:
 * never part of the payload or the digest. Null for any other draft, or when Comms is off.
 */
export interface DraftConversation {
  title: string | null;
  network: string | null;
  kind: string | null;
  /** An iMessage/SMS direct chat's number or address with most of it hidden ("••• ••• 0142"). */
  handle: string | null;
  topic: string | null;
  recent: Array<{ at: string; who: string; self: boolean; text: string }>;
}
let conversationLookup: (a: Approval) => DraftConversation | null = () => null;
export function setApprovalConversationLookup(fn: (a: Approval) => DraftConversation | null): void {
  conversationLookup = fn;
}

/** The addresses on the item a draft answers (recipients.ts fills it from a cache it warms); null = unknown. */
let recipientsLookup: (a: Approval) => string[] | null = () => null;
export function setApprovalRecipientsLookup(fn: (a: Approval) => string[] | null): void {
  recipientsLookup = fn;
}

// ── executors ───────────────────────────────────────────────────────────────

/** Which existing guarded executor runs a kind, and whether it is switched on. */
export function executorFor(kind: ApprovalKind, payload?: Record<string, unknown>): { name: string; available: boolean; enabled: boolean } {
  let e = newConversationDraft(kind, payload)
    ? { name: "comms-new-conversation", available: true, enabled: newConversationOn() }
    : commsDraft(kind, payload)
    ? { name: "comms-send", available: true, enabled: commsOmniOn() && commsSendEnabled() }
    : executorOf(kind);
  // Only proton_send.py can send attachments (it re-hashes each one against the approved draft). The
  // live-actions email route has no attachment support: a draft with files must never go out without them.
  if ((kind === "email" || kind === "email-reply") && payload?.attachments !== undefined && e.name !== "proton-send") e = { ...e, available: false, enabled: false };
  // OMNI_EXECUTORS=off wins over every family flag: nothing Omni proposes can be sent. A
  // `command` is not a send (Hermes runs its own paused call); it has its own switch.
  return kind !== "command" && kind !== "device-sign-in" && (omniConfig.executorsOff() || !omniConfig.executorKindAllowed(kind)) ? { ...e, enabled: false } : e;
}
function executorOf(kind: ApprovalKind): { name: string; available: boolean; enabled: boolean } {
  switch (kind) {
    case "command":
      // Not a sender: Hermes itself runs the call it paused. OMNI_COMMAND_APPROVALS=off
      // makes every such call un-approvable (it then never runs).
      return { name: "hermes-turn", available: true, enabled: !omniConfig.commandApprovalsOff() };
    case "action":
      // Not a sender either: approving starts a turn that does the approved steps (action-approvals.ts).
      return { name: "hermes-action-turn", available: true, enabled: !omniConfig.actionApprovalsOff() };
    case "email":
    case "email-reply":
      return omniConfig.emailExecutor() === "proton-send"
        ? { name: "proton-send", available: true, enabled: protonSendConfigured() }
        : { name: "prism-live-actions:email", available: true, enabled: config.actionsEmailEnabled };
    case "calendar-rsvp":
    case "calendar-invite":
      return { name: "prism-live-actions:calendar", available: true, enabled: config.actionsCalendarEnabled };
    case "device-sign-in":
      // Not a send: approving lets the parked sign-in request finish (routes/device.ts).
      return { name: "device-sign-in", available: true, enabled: true };
    case "tweet":
      return { name: "approved-tweet", available: true, enabled: tweetSendConfigured() };
    case "message":
      return { name: "prism-live-actions:matrix", available: true, enabled: config.actionsMatrixEnabled };
    default:
      // wallet-proposal: its executor (wallet.py propose) lives in the
      // agent repo and are not wired to this gateway yet.
      return { name: "none", available: false, enabled: false };
  }
}

/** The live-action route + body for an approval. */
export function liveActionRequest(kind: ApprovalKind, p: Record<string, unknown>): { path: string; body: Record<string, unknown> } | null {
  switch (kind) {
    case "email":
      return { path: "/api/actions/email/send", body: pick({ to: p.to, cc: p.cc, subject: p.subject, body: p.body }) };
    case "email-reply":
      return { path: "/api/actions/email/reply", body: pick({ noteId: p.noteId, expectTo: p.expectTo, cc: p.cc, body: p.body }) };
    case "message":
      return { path: "/api/actions/matrix/send", body: { roomId: p.roomId, body: p.body } };
    case "calendar-rsvp":
      return { path: "/api/actions/calendar/rsvp", body: { eventId: p.eventId, response: p.response } };
    case "calendar-invite":
      return { path: "/api/actions/calendar/create", body: pick({ title: p.title, start: p.start, end: p.end, attendees: p.attendees, location: p.location, description: p.description, withMeet: p.withMeet }) };
    default:
      return null;
  }
}

/** Outcome of one execution attempt. `not_sent` = provably nothing left the server. */
export type ExecOutcome =
  | { status: "sent"; detail: Record<string, unknown> }
  | { status: "failed"; detail: Record<string, unknown> }
  | { status: "unknown"; detail: Record<string, unknown> }
  | { status: "disabled"; detail: Record<string, unknown> };

/**
 * Run the approved request through an in-process call to the live-actions route,
 * carrying the deciding person's OWN credential (cookie / device bearer), so every
 * live-action gate applies unchanged: server owner, family flag, validation, HUMAN
 * origin (the credential is a session/device), idempotency (key = the approval id)
 * and the action audit.
 */
export type Executor = (o: { kind: ApprovalKind; payload: Record<string, unknown>; approvalId: string; headers: Record<string, string> }) => Promise<ExecOutcome>;

/**
 * Omni gateway — `/api/omni/*` (docs/omni-module.md; spec:
 * omniharmonicagent/docs/omni/integration-contract.md § 4–6). The OWNER-ONLY bridge
 * between the Omni app (iPhone/iPad/Mac) and Hermes (the agent on the Mac Mini, the
 * canonical thread store). Mounted BEFORE the gateway so the owner passthrough never
 * proxies these to the vault.
 *
 * GATES
 *  - `OMNI_ENABLED` (default off): every route, hooks included, answers 404.
 *  - App routes: the SERVER OWNER (OWNER_EMAIL) authenticated by a browser SESSION or a
 *    native DEVICE token (`pd_…`). An in-process MCP dispatch, the loopback owner token, a
 *    capability link or another account → 403; anonymous → 401. Mutations also pass the
 *    live-actions CSRF guard (JSON content type; Origin / Sec-Fetch-Site unless device).
 *  - Hook routes (`/hooks/*`, Hermes' omni-bridge plugin + the sweeps): loopback only
 *    (`isLocalRequest`) AND `Authorization: Bearer <OMNI_SERVICE_TOKEN>` (constant-time).
 *    They can PROPOSE and announce; they can never decide or execute anything.
 *  - Approval decisions additionally need a HUMAN origin (session/device; a client's
 *    `X-Prism-Action-Origin: agent` downgrade is honoured), the digest the person saw and
 *    an `Idempotency-Key`; execution goes only through Prism's live-action routes or the
 *    agent repo's send scripts, which can send only with a one-time grant (send-grant.ts).
 *  - `POST /approvals/:id/send-grant/verify` (a send script proving it was launched by an
 *    executor): loopback only; the grant in the body is the whole credential.
 */
import { forumTopics, isForumThread, resolveThreadRedirect } from "../comms/forums";
import { apnsApplicationForDevice, apnsEnabled, isApnsToken, isApnsEnvironment, isNotificationPreview, saveApnsToken, removeApnsTokenForDevice } from "../apns";
import { proposeApproval } from "../omni/propose";
import { bodyLimit } from "hono/body-limit";
import { importOmniMedia, importOmniEdit, sendAttachmentToStudio, MediaImportError, MEDIA_MAX_BYTES } from "../omni/media-import";
import { sendChatPhotoToStudio } from "../comms/photo-to-studio";
import { proactiveIntake, acknowledgeProactiveIntake } from "../omni/proactive-intake";
import { Hono, type Context } from "hono";
import { omniVoiceApi } from "./omni-voice";
import { omniVoiceHooks } from "./omni-voice-hooks";
import { omniSearchHooks } from "./omni-search-hooks";
import { voiceEngineHealth } from "../omni/voice-synthesis";
import { omniVoiceSetting } from "../omni/voice-settings";
import { streamSSE } from "hono/streaming";
import { timingSafeEqual } from "node:crypto";
import { resolveActor, requestVia } from "../auth/actor";
import { isLocalRequest } from "../auth/local";
import { consumeRateLimit } from "../middleware/ratelimit";
import { csrfRefusal, readCapped } from "./actions";
import { IDEMPOTENCY_KEY_RE } from "../actions/store";
import { omniConfig, OMNI_API_VERSION, OMNI_MIN_CLIENT } from "../omni/config";
import { reviewedNudgeJob } from "../omni/reviewed-jobs";
import { listSkills, readSkill, saveSkill, SkillError, SKILL_CAP } from "../omni/skills";
import { reserveJobCreation, finishJobCreation } from "../omni/job-creations";
import { hermes, HermesError, SESSION_ID_RE, JOB_ID_RE, type HermesSession, type HermesMessage } from "../omni/hermes-client";
import {
  sha256,
  THREAD_STATES,
  bumpUnread,
  ensureThread,
  eventsAfter,
  getThread,
  getTurn,
  activeTurn,
  listThreads,
  newId,
  sweepRunningTurns,
  runningThreadIds,
  runningRunIds,
  omniAudit,
  threadCards,
  updateThread,
  setThreadAutoState, setThreadModel, setThreadTuning,
  turnByKey,
  lastTurn,
  type ThreadRow,
  type ThreadState,
} from "../omni/store";
import { spokenOf, stripSpokenGuidance, stripSpokenPreview, withSpokenGuidance } from "../omni/voice-turn";
import { announceDraft, answerShowsOnWatch, cancelTurn, emit, liveTurnCount, notifyTurnEnded, retryFor, retryRefused, startTurn, stopOrphanedRuns, stripNotes, withNotes } from "../omni/turns";
import { config } from "../config";
import { bareToolName } from "../omni/stream";
import { publishNotice, pushOmni, subscribeNotices, subscribeThread, type ThreadMessage } from "../omni/bus";
import {
  APPROVAL_KINDS,
  SERVER_ONLY_KINDS,
  ApprovalInputError,
  approvalView,
  claimApproval,
  closeApproval,
  createApproval,
  executorFor,
  expireApprovals,
  finishApproval,
  getApproval,
  listApprovals,
  liveActionRequest,
  rawIdemKey,
  threadApprovals,
  unclaimApproval,
  validatePayload,
  type ApprovalStatus,
  type ExecOutcome,
  type Executor,
} from "../omni/approvals";
import { buildToday, buildTasksPage, localDate, validDate, type Dispatch } from "../omni/today";
import { runProtonSend } from "../omni/proton-send";
import { echoOmniSentEmail } from "../comms/email-send";
import { replyRecipientsCheck, warmOriginalRecipients } from "../omni/recipients";
import { labelRoomIdsIn, warmRoomLabels } from "../omni/room-labels";
import { MAX_MODELS, modelAllowlist, offerModel } from "../omni/model-list";
import type { Effort } from "../omni/models";
import { EFFORTS, isAllowed, isEffort, modelCatalog, modelForAttachments, modelMenu, parseChoice, readsImages, reportUnavailable } from "../omni/models";
import { resolveVaultEntry } from "../db";
import * as access from "../omni/model-access";
import { leftOutReport, noteLeftOut, offerFor, offerTaken } from "../omni/left-out";
import { workSummary } from "../omni/chat-summary";
import { PERSONAL_ABOUT, autoConfigured, autoDecisionView, autoMenuEntry, autoModelForAttachments, configuredRoutes, defaultChoice, isAuto, newChatsOnAuto, privateRoute, setNewChatsOnAuto, AUTO } from "../omni/auto-model";
import { UploadError, isImage, attachmentDataUrls, attachmentIdsOf, attachmentViews, deleteUnsentUpload, getUpload, isUploadId, markAttached, receiveUpload, resolveAttachments, splitAttachments, startUploadSweeper, stripAttachmentsPreview, uploadPath, uploadView, withAttachments, type UploadRow } from "../omni/uploads";
import { createReadStream, existsSync } from "node:fs";
import { Readable } from "node:stream";
import { defaultModelEditable, setHermesDefaultModel } from "../omni/default-model";
import { runTweetSend } from "../omni/tweet-send";
import { consumeSendGrant } from "../omni/send-grant";
import { withReplyContext } from "../omni/reply-context";
import { applySupersede, planSupersede, type SupersedePlan } from "../omni/supersede";
import { existingChatFor, isNewConversationDraft, newConversationChannel, newConversationOf } from "../comms/omni-new-conversation";
import { parseHandle } from "../comms/conversations";
import { DRAFT_MAX_BYTES, DraftAttachmentError, contentDisposition, draftAttachmentIds, draftAttachmentsOf, isDraftAttachmentId, readDraftAttachment, releaseDraftAttachments, stageDraftAttachment, startDraftAttachmentSweeper } from "../omni/draft-attachments";
import { requestClientId } from "../middleware/client-scope";
import { putWatchSettings, watchRefusal, watchSettings, watchTokens } from "../omni/watch-settings";
import { COMMS_CLIENT_ID, OMNI_CLIENT_ID } from "../auth/device";
import { clientShowsMedia, DraftMediaGone, draftMediaOf, readDraftMediaBytes } from "../comms/omni-media";
import { commsDraftChannel, commsThreadRoom, draftBodyProblem, draftClientId, isCommsDraft, isCommsOmniThread, omniThreadFor } from "../comms/omni";

import { DIALS, type InterruptContext } from "../omni/nudge-policy";
import { priorNudgeSources, resolveNudgeSource, nudgeWeeklyAudit, latestNudgeAudit, FRESHNESS_SUBSYSTEMS, NUDGE_KINDS, upsertNudge, listNudges, getNudge, nudgeAction, nudgeSettings, setNudgeSettings, bindNudgeThread, retireActiveNudges, NUDGE_RETIRE_MIGRATION, type Candidate } from "../omni/nudges";
import { startNudgeDelivery } from "../omni/nudge-delivery";
import { startOvernightMedia } from "../omni/overnight-media";
import { resolveNote, readNoteContent } from "../omni/records";
import { CardError, cardView, cardsByThread, getCard, startOfLocalDay } from "../omni/cards";
import { pushSummary } from "../omni/card-push";
import { db } from "../db";
import { actionGrants, runApprovedAction } from "../omni/action-approvals";
import { parseCardPublish, publishCard, listCardViews, snoozeCard, dismissCard, chooseCardOption, instructCard, cardAfterProposal, cardAfterDecision, relinkApproval, resolveCardSource, settleCardDrafts, updateCardFromThread } from "../omni/card-flow";
import { readableNudgeText } from "../omni/titles";
import { searchThreadText, startThreadIndexer } from "../omni/thread-search";
import { settledState } from "../omni/thread-state";
import { wakeNotice } from "../omni/wake-notices";
import { proactiveSourceHealth } from "../omni/source-health";
import { syncAttentionPreferences, AttentionPreferenceError } from "../omni/attention-preferences";
import { parseProactiveDecision, publishProactive, proactiveMessages, proactiveContext, recordProactiveOwnerTurn, proactiveOwnerScope, resolveProactiveSources, proactiveNudgePresentation, suppressedProactiveSources, ProactiveError } from "../omni/proactive";
import { openLoneApprovalChat } from "../omni/lone-approval";
import { approvalBody } from "../omni/push-text";
import { MAX_REVIEW_BODY, SpeakerReviewError, answerSpeakerRow, askRows, closeSpeakerReview, getSpeakerReview, listSpeakerReviews, parseSpeakerReview, pruneSpeakerReviews, saveSpeakerReview, speakerClip, speakerReviewView } from "../omni/speaker-reviews";
import { parseRoutinePublish, publishRoutine, routineContext, routineMessages, RoutineError } from "../omni/routines";

export const omniApi = new Hono();

// ── wiring ──────────────────────────────────────────────────────────────────

type AppLike = { request: (input: string, init?: RequestInit) => Response | Promise<Response> };
let appRef: AppLike | null = null;

/** Mount under `/api/omni` and keep the app for in-process calls (executor, Today). */
export function mountOmni(app: Hono): void {
  appRef = app as unknown as AppLike;
  // No in-memory stream survives a restart: a turn left `running` is interrupted — and the
  // Hermes run it was following is asked to stop (nobody is listening to it any more).
  const orphans = omniConfig.enabled() ? runningRunIds() : [];
  const interrupted = omniConfig.enabled() ? runningThreadIds() : [];
  sweepRunningTurns();
  for (const t of interrupted) notifyTurnEnded(t, "interrupted");
  if (orphans.length) stopOrphanedRuns(orphans);
  app.route("/api/omni", omniApi);
  if (omniConfig.enabled()) {
    startNudgeDelivery();
    startThreadIndexer();
    startUploadSweeper();
    startDraftAttachmentSweeper();
    startOvernightMedia();
    try {
      const retired = retireActiveNudges(omniConfig.ownerEmail());
      if (retired) console.log(`[omni] retired ${retired} nudge(s) (${NUDGE_RETIRE_MIGRATION})`);
    } catch {
      console.error("[omni] nudge retirement failed; it runs again at the next start");
    }
  }
}

/** The person's own credential + CSRF-relevant headers, for an in-process call made on
 *  their behalf (so the inner route judges the SAME person and origin). */
function forwardHeaders(c: Context, extra: Record<string, string> = {}): Record<string, string> {
  const h: Record<string, string> = { "content-type": "application/json", ...extra };
  for (const k of ["cookie", "authorization", "origin", "sec-fetch-site", "x-prism-vault"]) {
    const v = c.req.header(k);
    if (v) h[k] = v;
  }
  return h;
}
function dispatcherFor(c: Context): Dispatch {
  return async (path, init) => {
    if (!appRef) throw new Error("omni_not_mounted");
    return appRef.request(path, { method: init.method, headers: forwardHeaders(c), body: init.body !== undefined ? JSON.stringify(init.body) : undefined });
  };
}

/** Default executor: the live-action route, in process, with the decider's credential. */
const liveActionExecutor: Executor = async ({ kind, payload, approvalId, headers }) => {
  const exec = executorFor(kind);
  if (!exec.available) return { status: "disabled", detail: { error: "executor_unavailable", executor: exec.name } };
  if (!exec.enabled) return { status: "disabled", detail: { error: "executor_disabled", executor: exec.name } };
  const req = liveActionRequest(kind, payload);
  if (!req || !appRef) return { status: "disabled", detail: { error: "executor_unavailable", executor: exec.name } };
  let res: Response;
  try {
    res = await appRef.request(req.path, { method: "POST", headers: { ...headers, "idempotency-key": `omni-${approvalId}` }, body: JSON.stringify(req.body) });
  } catch {
    return { status: "unknown", detail: { error: "executor_error" } };
  }
  const j = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  const out: Record<string, unknown> = { executor: exec.name, httpStatus: res.status };
  for (const k of ["error", "detail", "sent", "messageId", "eventId", "id"]) if (j[k] !== undefined) out[k] = j[k];
  if (res.ok) return { status: "sent", detail: out };
  if (res.status === 503 && j.error === "actions_disabled") return { status: "disabled", detail: { ...out, error: "executor_disabled" } };
  // Live actions say `sent: false` when nothing provably left the server; anything else may have.
  if (j.sent === false || res.status === 400 || res.status === 403 || res.status === 404 || res.status === 409 || res.status === 415 || res.status === 422 || res.status === 429) {
    return { status: "failed", detail: out };
  }
  return { status: "unknown", detail: out };
};
/** Map one comms send route's answer to an outcome (shared by the text and the attachment call). */
function commsSendOutcome(res: Response, j: Record<string, unknown>, out: Record<string, unknown>): ExecOutcome {
  if (res.ok && typeof j.eventId === "string") return { status: "sent", detail: out };
  // Refused before anything was attempted (switched off, rate limited): the draft stays pending.
  if ((res.status === 403 && j.error === "send_disabled") || (res.status === 404 && j.error === "comms_disabled") || res.status === 429) {
    return { status: "disabled", detail: { ...out, error: j.error === "rate_limited" || res.status === 429 ? "rate_limited" : "executor_disabled" } };
  }
  if (j.maybeSent === true || res.ok) return { status: "unknown", detail: out };
  if (res.status >= 400 && res.status < 500) return { status: "failed", detail: out };
  if (res.status === 502 && j.maybeSent === false) return { status: "failed", detail: out };
  return { status: "unknown", detail: out };
}
async function commsSendDetail(res: Response): Promise<{ j: Record<string, unknown>; out: Record<string, unknown> }> {
  const j = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  const out: Record<string, unknown> = { executor: "comms-send", httpStatus: res.status };
  for (const k of ["error", "eventId", "maybeSent"]) if (j[k] !== undefined) out[k] = j[k];
  return { j, out };
}

/**
 * An approved Comms reply draft (comms/omni.ts): the SAME route an owner-typed message takes
 * (POST /api/comms/threads/:id/messages), in process, with the decider's own device credential — so
 * every comms send gate applies unchanged (flags, device-only human origin, rate limit, text rules,
 * the live room checks, the send ledger, the `comms.send` audit). The body is the approved payload's,
 * byte for byte; the clientId is derived from the approval (a second attempt is deduped by the ledger).
 * Refused when the conversation's channel is no longer the one the draft was bound to.
 *
 * A draft carrying media (comms/omni-media.ts) posts the approved file first through the attachment
 * route (POST …/attachments, clientId derived from `approvalId:media`), then the caption as a text
 * message. The file is re-read and re-hashed first; a changed or vanished file sends nothing.
 */
export const commsDraftExecutor: Executor = async ({ payload, approvalId, headers }) => {
  const threadId = resolveThreadRedirect(String(payload.commsThreadId));
  // A forum draft names its topic; one bound before grouping names only the topic's room.
  const topic = typeof payload.commsTopicId === "string" ? payload.commsTopicId
    : isForumThread(threadId) && typeof payload.roomId === "string" ? forumTopics(threadId).find((t) => t.roomId === payload.roomId)?.id ?? null : null;
  const room = commsThreadRoom(threadId, topic);
  if (!room || typeof payload.roomId !== "string" || room.roomId !== payload.roomId) return { status: "failed", detail: { error: "target_changed", executor: "comms-send" } };
  const media = draftMediaOf(payload);
  // A media-only draft has no body key; a text draft without one is not sendable.
  const body = typeof payload.body === "string" ? payload.body : media ? "" : null;
  if (body === null || !appRef) return { status: "disabled", detail: { error: "executor_unavailable", executor: "comms-send" } };
  if ((body !== "" || !media) && draftBodyProblem(body)) return { status: "failed", detail: { error: "draft_refused", executor: "comms-send" } };
  const base = `/api/comms/threads/${encodeURIComponent(threadId)}`;

  // An email conversation: the SAME route a reply he types in Comms takes, with the To / Cc / Subject
  // bound into this draft (comms/omni.ts emailDraftEcho). That route re-reads the email and refuses
  // (target_changed) if the recipients are no longer these, then sends through proton_send.py with
  // its own one-time grant.
  if (room.network === "email") {
    const echo = payload.email as { to?: unknown; cc?: unknown; subject?: unknown } | undefined;
    if (media || !echo || !Array.isArray(echo.to) || typeof echo.subject !== "string") return { status: "failed", detail: { error: "target_changed", executor: "comms-send" } };
    let res: Response;
    try {
      res = await appRef.request(`${base}/messages`, {
        method: "POST",
        headers: { ...headers, "content-type": "application/json" },
        body: JSON.stringify({ clientId: draftClientId(approvalId), text: body, email: { to: echo.to, cc: Array.isArray(echo.cc) ? echo.cc : [], subject: echo.subject } }),
      });
    } catch {
      return { status: "unknown", detail: { error: "executor_error", executor: "comms-send" } };
    }
    const { j, out } = await commsSendDetail(res);
    return commsSendOutcome(res, j, out);
  }

  let mediaEventId: string | undefined;
  if (media) {
    let bytes: Buffer;
    try {
      bytes = await readDraftMediaBytes(media);
    } catch (e) {
      return { status: "failed", detail: { error: e instanceof DraftMediaGone ? "target_changed" : "executor_error", executor: "comms-send" } };
    }
    const form = new FormData();
    form.set("clientId", draftClientId(`${approvalId}:media`));
    form.set("kind", media.kind);
    if (media.w && media.h) { form.set("w", String(media.w)); form.set("h", String(media.h)); }
    if (media.kind === "video" && media.durationMs) form.set("durationMs", String(media.durationMs));
    form.set("file", new File([new Uint8Array(bytes)], media.name, { type: media.mime }));
    // The multipart boundary is the request's own: drop any content-type the caller carried.
    const { "content-type": _ct, "Content-Type": _CT, ...formHeaders } = headers;
    let res: Response;
    try {
      res = await appRef.request(`${base}/attachments${room.topic ? `?topic=${encodeURIComponent(room.topic)}` : ""}`, { method: "POST", headers: formHeaders, body: form });
    } catch {
      return { status: "unknown", detail: { error: "executor_error", executor: "comms-send" } };
    }
    const { j, out } = await commsSendDetail(res);
    const r = commsSendOutcome(res, j, out);
    // Nothing else is sent unless the file went out.
    if (r.status !== "sent") return r;
    mediaEventId = String(j.eventId);
    if (body === "") return { status: "sent", detail: { ...out, mediaEventId, captionSent: false } };
  }

  let res: Response;
  try {
    res = await appRef.request(`${base}/messages`, {
      method: "POST",
      headers: { ...headers, "content-type": "application/json" },
      // A forum draft posts in the topic it was bound to (comms/forums.ts).
      body: JSON.stringify({ clientId: draftClientId(approvalId), text: body, ...(room.topic ? { topic: room.topic } : {}) }),
    });
  } catch {
    // The caption request may have reached the room before it failed.
    if (mediaEventId) return { status: "sent", detail: { executor: "comms-send", eventId: mediaEventId, mediaEventId, captionSent: false, captionMaybeSent: true, captionError: "executor_error" } };
    return { status: "unknown", detail: { error: "executor_error", executor: "comms-send" } };
  }
  const { j, out } = await commsSendDetail(res);
  const r = commsSendOutcome(res, j, out);
  if (!mediaEventId) return r;
  // The picture is out: whatever happened to the caption, the draft is sent.
  if (r.status === "sent") return { status: "sent", detail: { ...out, mediaEventId, captionSent: true } };
  // An unknown caption outcome (5xx, maybeSent) may still have reached the room: say so, so Comms
  // doesn't ask the owner to type a caption that may already be there.
  return {
    status: "sent",
    detail: {
      executor: "comms-send", eventId: mediaEventId, mediaEventId, captionSent: false,
      ...(r.status === "unknown" ? { captionMaybeSent: true } : {}),
      httpStatus: res.status, captionError: String(j.error ?? `http_${res.status}`),
    },
  };
};

/** Does this Omni build show a Comms reply draft's conversation on its card? `X-Omni-Features` lists tokens. */
export function omniShowsCommsDrafts(c: Context): boolean {
  return (c.req.header("x-omni-features") ?? "").split(",").some((t) => t.trim().toLowerCase() === "comms-drafts");
}

/** Does this Omni build show a new-conversation draft as it must be read (name, the address in full, what the service will do)? */
export function omniShowsNewConversations(c: Context): boolean {
  return (c.req.header("x-omni-features") ?? "").split(",").some((t) => t.trim().toLowerCase() === "new-conversation");
}

/**
 * An approved NEW iMessage/SMS conversation (comms/omni-new-conversation.ts): the SAME route an
 * owner-typed first message takes (POST /api/comms/conversations), in process, with the decider's own
 * device credential, so its gates apply unchanged (flags, device-only human origin, rate limit, text
 * rules, the send ledger, the `comms.send` audit). The address, the service and the text are the
 * approved payload's; the clientId is derived from the approval (a second attempt is deduped by the
 * ledger). If a conversation with that address exists by now the route sends NOTHING and answers
 * `existing`: the draft fails as `target_changed` instead of opening a second chat.
 */
export const newConversationExecutor: Executor = async ({ payload, approvalId, headers }) => {
  const n = newConversationOf(payload);
  const out = { executor: "comms-new-conversation" };
  if (!n || typeof payload.body !== "string" || !appRef) return { status: "disabled", detail: { ...out, error: "executor_unavailable" } };
  if (draftBodyProblem(payload.body)) return { status: "failed", detail: { ...out, error: "draft_refused" } };
  let res: Response;
  try {
    res = await appRef.request("/api/comms/conversations", {
      method: "POST",
      headers: { ...headers, "content-type": "application/json" },
      body: JSON.stringify({ clientId: draftClientId(`${approvalId}:new`), handle: n.handle, network: n.network, text: payload.body }),
    });
  } catch {
    return { status: "unknown", detail: { ...out, error: "executor_error" } };
  }
  const j = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  const detail: Record<string, unknown> = { ...out, httpStatus: res.status };
  for (const k of ["error", "eventId", "maybeSent", "threadId", "pending"]) if (j[k] !== undefined) detail[k] = j[k];
  // A conversation with this address appeared since the draft was written: nothing was sent.
  if (res.ok && j.existing === true) return { status: "failed", detail: { ...detail, error: "target_changed" } };
  return commsSendOutcome(res, j, detail);
};

/** Approved emails go to proton_send.py unless OMNI_EMAIL_EXECUTOR=live-actions (option B). */
const defaultExecutor: Executor = (o) =>
  isNewConversationDraft(o) ? newConversationExecutor(o)
    : isCommsDraft(o) ? commsDraftExecutor(o)
    : (o.kind === "email" || o.kind === "email-reply") && omniConfig.emailExecutor() === "proton-send"
    ? runProtonSend(o.kind, o.payload, o.approvalId)
    : o.kind === "tweet" ? runTweetSend(o.payload, o.approvalId) : liveActionExecutor(o);
let executor: Executor = defaultExecutor;
export function setOmniExecutorForTests(e: Executor | null): void {
  executor = e ?? defaultExecutor;
}
/**
 * Run an approval a HUMAN DEVICE request already created and claimed (comms/email-send.ts: the
 * owner's Send in Comms IS the approval of that exact message, D9) through the SAME executor
 * `decide` uses — proton_send.py with a one-time send grant for email. No other sender exists.
 * Takes only the approval id: it must be `approved` and claimed via `via`; the stored payload runs.
 */
export async function runClaimedApproval(approvalId: string, via: string): Promise<ExecOutcome> {
  // Enforced, not assumed: only an approval CLAIMED by that door, and only its STORED payload.
  const a = getApproval(omniConfig.ownerEmail(), approvalId);
  if (!a || a.status !== "approved" || a.decidedVia !== via) return { status: "disabled", detail: { error: "not_claimed" } };
  return executor({ kind: a.kind, payload: a.payload, approvalId: a.id, headers: {} });
}

// ── gates ───────────────────────────────────────────────────────────────────

omniApi.use("*", async (c, next) => {
  if (!omniConfig.enabled()) return c.json({ error: "not_found" }, 404);
  await next();
});

const hookAuthorized = (c: Context): boolean => {
  const want = omniConfig.serviceToken();
  if (!want || want.length < 16) return false;
  if (!isLocalRequest((k) => c.req.header(k))) return false;
  const h = c.req.header("authorization") ?? "";
  if (!h.startsWith("Bearer ")) return false;
  const a = Buffer.from(h.slice(7));
  const b = Buffer.from(want);
  return a.length === b.length && timingSafeEqual(a, b);
};

/** The one route a SEND SCRIPT calls (send-grant.ts): loopback only; the one-time grant
 *  in the body is its whole credential. It can only consume a grant an executor minted. */
/** `POST /uploads` (omni/uploads.ts): multipart, device token only. */
const UPLOAD_PATH = /^(\/api\/omni)?\/uploads$/;
const GRANT_VERIFY_PATH = /^(\/api\/omni)?\/approvals\/[^/]+\/send-grant\/verify$/;

omniApi.use("*", async (c, next) => {
  if (c.req.path.startsWith("/api/omni/hooks/") || c.req.path.startsWith("/hooks/")) {
    if (!hookAuthorized(c)) return c.json({ error: "forbidden" }, 403);
    return next();
  }
  if (GRANT_VERIFY_PATH.test(c.req.path)) {
    if (c.req.method !== "POST" || !isLocalRequest((k) => c.req.header(k))) return c.json({ error: "forbidden" }, 403);
    return next();
  }
  const via = requestVia(c);
  if (via === "anon") return c.json({ error: "unauthorized" }, 401);
  if (via !== "session" && via !== "device") return c.json({ error: "forbidden", detail: "sign in on the device (session or device token)" }, 403);
  const actor = resolveActor(c);
  if (actor.kind !== "user" || actor.email.toLowerCase() !== omniConfig.ownerEmail()) return c.json({ error: "forbidden" }, 403);
  if (c.req.method === "POST" && UPLOAD_PATH.test(c.req.path)) {
    // The one route whose body is multipart, which a cross-site form could send with a browser's cookie:
    // it takes the app's device token only (a bearer no page can attach), so the JSON rule is not needed.
    if (via !== "device") return c.json({ error: "forbidden", detail: "attachments are uploaded with the app's device token" }, 403);
  } else if (c.req.method !== "GET" && c.req.method !== "HEAD") {
    const csrf = csrfRefusal(c, via);
    if (csrf) return csrf;
  }
  await next();
});

omniApi.route("/voice", omniVoiceApi);
/** What the watch may do (omni/watch-settings.ts). The Comms app uses /api/comms/watch. */
omniApi.get("/watch", (c) => { c.header("Cache-Control", "no-store"); return c.json({ watch: watchSettings() }); });
omniApi.put("/watch", async (c) => putWatchSettings(c, omniConfig.ownerEmail(), await jsonBody(c)));

/** Omni's own registration; browser credentials and Prism device credentials cannot claim it. */
omniApi.post("/push", async c => {
  const actor = resolveActor(c);
  if (requestVia(c) !== "device" || actor.kind !== "user" || !actor.deviceId || apnsApplicationForDevice(actor.deviceId) !== "omni") return c.json({ error: "omni_device_token_required" }, 403);
  const retry = consumeRateLimit(`omni-push:${actor.deviceId}`, 20, 60_000);
  if (retry !== null) { c.header("Retry-After", String(retry)); return c.json({ error: "rate_limited", retryAfter: retry }, 429); }
  const b = await jsonBody(c);
  if (!b) return c.json({ error: "bad_request", detail: "bounded JSON body required" }, 400);
  if (!isApnsToken(b.token) || !isApnsEnvironment(b.environment)) return c.json({ error: "bad_request", detail: "token (hex) and environment (sandbox|production) required" }, 400);
  if (b.preview !== undefined && !isNotificationPreview(b.preview)) return c.json({ error: "bad_request", detail: "preview must be generic, title or title_preview" }, 400);
  saveApnsToken({ deviceId: actor.deviceId, email: actor.email, vaultId: actor.vaultId, token: b.token, environment: b.environment, application: "omni", ...(isNotificationPreview(b.preview) ? { preview: b.preview } : {}) });
  return c.json({ ok: true, apnsEnabled: apnsEnabled("omni") });
});
omniApi.delete("/push", c => {
  const actor = resolveActor(c);
  if (requestVia(c) !== "device" || actor.kind !== "user" || !actor.deviceId || apnsApplicationForDevice(actor.deviceId) !== "omni") return c.json({ error: "omni_device_token_required" }, 403);
  return c.json({ ok: removeApnsTokenForDevice(actor.deviceId) });
});

const MAX_BODY = 512 * 1024;
async function jsonBody(c: Context): Promise<Record<string, unknown> | null> {
  const text = await readCapped(c.req.raw, MAX_BODY);
  if (text === null) return null;
  if (!text.trim()) return {};
  try {
    const v = JSON.parse(text);
    return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}
const bad = (c: Context, detail: string) => c.json({ error: "bad_request", detail }, 400);

function hermesFailure(c: Context, e: unknown): Response {
  if (e instanceof HermesError) return c.json({ error: e.code }, e.status as 400);
  console.error(`[omni] ${(e as Error)?.message}`);
  return c.json({ error: "internal_error" }, 500);
}
function cardFailure(c: Context, e: unknown): Response {
  if (e instanceof CardError) return c.json({ error: e.code, ...(e.detail ? { detail: e.detail } : {}) }, e.status);
  return hermesFailure(c, e);
}
const iso = (v: number | null | undefined) => (v ? new Date(v).toISOString() : null);
const tsIso = (v: number | string | null | undefined): string | null => {
  if (v == null) return null;
  if (typeof v === "number") return new Date(v < 1e12 ? v * 1000 : v).toISOString();
  return Number.isNaN(Date.parse(v)) ? null : new Date(v).toISOString();
};

// ── threads ─────────────────────────────────────────────────────────────────

/**
 * @param gone Hermes — the canonical thread store — answered with its COMPLETE session list
 *   and this thread is not in it: only the gateway's own row is left (Hermes pruned or reset
 *   its sessions; the dev stub lost its memory). The transcript cannot be read any more, so
 *   the app shows it as "no longer available" and offers to remove it (`PATCH {archived}`).
 */
function threadView(t: ThreadRow | null, s: HermesSession | null, gone = false): Record<string, unknown> {
  const id = t?.id ?? s!.id;
  const running = !!activeTurn(id);
  const hermesActive = s?.last_active ? s.last_active * 1000 : 0;
  const pending = threadApprovals(id).some((a) => a.status === "pending");
  // Imported session history has no runtime signal. Preserve every persisted state,
  // including an owner-selected waiting state; never infer completion from age.
  const state: ThreadState = running ? "working" : pending ? "needs-you" : !t ? "conversation" : settledState(t.state, lastTurn(id), threadApprovals(id));
  return {
    id,
    // A name someone chose → the name Hermes' titler gave it → the gateway's cached copy of that.
    // A title that names a Matrix room by its id ("!abc:localhost") shows the room's name instead.
    title: labelRoomIdsIn(t?.title ?? s?.title ?? t?.autoTitle ?? null),
    state,
    objective: t?.objective ?? null,
    taskNoteId: t?.taskNoteId ?? null,
    lastActivityAt: iso(Math.max(t?.lastActivityAt ?? 0, hermesActive)) ,
    unread: t?.unread ?? 0,
    pinned: s?.pinned ?? t?.pinned ?? false,
    archived: s?.archived ?? t?.archived ?? false,
    nextCheckAt: null,
    waitingOn: null,
    model: s?.model ?? null,
    // The model chosen for this conversation in the app (null = Hermes' default); sent on each turn.
    modelChoice: t?.modelChoice ?? null,
    // How hard it thinks here (null = the agent's own setting), and its faster mode.
    effort: t?.tuning.effort ?? null, fast: t?.tuning.fast ?? false,
    // Auto threads: the last routing decision (option, model, reason, whether it is personal-local). Never the text.
    ...(t?.autoState?.last ? { autoDecision: autoDecisionView(t.autoState) } : {}),
    // With OMNI_PRIVATE_CHATS=on: may every AI here read it (`open`), or not (`private`), or is it from before anyone
    // looked (`unsorted`); and the other model to offer when the last answer went without private notes.
    ...(omniConfig.privateChats() === "on" ? { privacy: access.privacyOf(id, modelAllowlist(), privateRoute()?.choice ?? null), offer: offerFor(id) } : {}),
    // The last message was refused by its model's provider: the model to have it answered by instead.
    ...(running ? {} : { retry: retryFor(id) }),
    preview: typeof s?.preview === "string" ? stripSpokenPreview(stripAttachmentsPreview(s.preview)) : (s?.preview ?? null),
    messageCount: s?.message_count ?? null,
    running,
    lastSeq: t?.eventSeq ?? 0,
    source: t?.source ?? (s ? "hermes" : null),
    gone,
  };
}

/** How many unlisted threads one list request asks Hermes about. */
const GONE_LOOKUPS = 40;
const PRESENCE_TTL_MS = 5 * 60_000;
const presence = new Map<string, { at: number; v: HermesSession | "gone" }>();
/** Does Hermes still have this session? Its own answer, remembered for a few minutes so a
 *  list that is polled does not ask again for every archived thread. `unknown` = could not ask. */
async function sessionPresence(id: string): Promise<HermesSession | "gone" | "unknown"> {
  const hit = presence.get(id);
  if (hit && Date.now() - hit.at < PRESENCE_TTL_MS) return hit.v;
  let v: HermesSession | "gone";
  try {
    v = await hermes.getSession(id);
  } catch (e) {
    if (!(e instanceof HermesError && e.code === "not_found")) return "unknown";
    v = "gone";
  }
  if (presence.size > 2000) presence.clear();
  presence.set(id, { at: Date.now(), v });
  return v;
}
export function resetOmniPresenceForTests(): void {
  presence.clear();
}

// ── models ──────────────────────────────────────────────────────────────────

/**
 * The models a conversation may be switched to: `OMNI_MODEL_ALLOWLIST`, each marked available
 * against Hermes' own inventory (`/api/model/options`). Off (`enabled: false`) without an
 * allowlist — then Hermes is not asked.
 */
omniApi.get("/models", async (c) => {
  if (!modelAllowlist().length) return c.json({ enabled: false, models: [], hermesDefault: null, defaultEditable: false });
  try {
    const options = await hermes.modelOptions();
    const models = modelMenu(options);
    reportUnavailable(models);
    // "Auto" (`omni/auto-model.ts`) leads the list when it is configured; an app renders it like any entry.
    const auto = autoMenuEntry(options);
    // `hermesDefaultVision`: can the model a conversation without a choice runs on read an attached picture?
    // `defaultEditable`: this Hermes has the default-model route (§ Default model); otherwise the reason it is read-only.
    const editable = await defaultModelEditable();
    return c.json({
      enabled: true, models: auto ? [auto, ...models] : models, hermesDefault: options.current, hermesDefaultVision: options.current ? readsImages(options.current) : null,
      defaultEditable: editable.editable, ...(editable.editable ? {} : { defaultReadOnlyReason: editable.reason }),
      // "Start new chats on Auto" (PUT /models/new-chats). Absent without Auto: there is nothing to set.
      ...(auto ? { newChatsOnAuto: newChatsOnAuto() } : {}),
    });
  } catch (e) {
    return hermesFailure(c, e);
  }
});

/**
 * Change Hermes' DEFAULT model: what Telegram, scheduled jobs, meetings and every conversation
 * without its own choice run on (`omni/default-model.ts`). Owner, from a signed-in device, never
 * an agent. Only an allowlisted model Hermes reports as reachable. The answer's `hermesDefault`
 * is what Hermes names after the attempt, on success and on failure.
 */
omniApi.put("/models/default", async (c) => {
  const o = humanOrigin(c);
  if (!o.human) return c.json({ error: "human_origin_required" }, 403);
  const b = await jsonBody(c);
  if (!b) return bad(c, "a JSON object body is required");
  const choice = parseChoice(b);
  if (!choice) return bad(c, "{provider, model}");
  // Auto is a per-conversation choice; Hermes' default must be a real model.
  if (isAuto(choice)) return c.json({ error: "model_not_allowed" }, 400);
  // The same rule as choosing a model for a conversation (allowlisted, and Hermes can reach it now).
  const refusal = await modelChoiceRefusal(c, choice);
  if (refusal) return refusal;
  const owner = omniConfig.ownerEmail();
  const by = o.device ? `device ${o.device}` : o.via;
  const audit = (status: string, error?: string) =>
    omniAudit({ actor: owner, via: o.via, action: "model.default", digest: null, status, error: error ?? null });
  try {
    const editable = await defaultModelEditable();
    if (!editable.editable) return c.json({ error: "default_model_off", reason: editable.reason }, 409);
    const r = await setHermesDefaultModel(choice, by);
    if (!r.ok) {
      audit("failed", `${r.error}: ${choice.provider}:${choice.model}`);
      // 409 = the old default is in place (a definite outcome); 500 = it is not, and could not be put back.
      return c.json({ error: r.error, detail: r.detail, hermesDefault: r.now }, r.error === "default_model_inconsistent" ? 500 : 409);
    }
    if (r.changed) audit("ok", `${r.before ? `${r.before.provider}:${r.before.model}` : "none"} -> ${choice.provider}:${choice.model}`);
    // The menu as Hermes lists it now (the new default marked); the app shows this, not its own guess.
    return c.json({ changed: r.changed, hermesDefault: r.now, models: modelMenu(await hermes.modelOptions()) });
  } catch (e) {
    return hermesFailure(c, e);
  }
});

/** Every model Hermes is signed in to, each marked offered in the app or not. `inUse`: Auto needs it. */
omniApi.get("/models/catalog", async (c) => {
  try {
    const auto = configuredRoutes().map((r) => r.choice);
    c.header("Cache-Control", "private, no-store");
    return c.json({
      providers: modelCatalog(await hermes.modelOptions()).map((p) => ({
        ...p, models: p.models.map((m) => ({ ...m, inUse: auto.some((a) => a.provider === p.provider && a.model === m.model) })),
      })),
    });
  } catch (e) {
    return hermesFailure(c, e);
  }
});
/** Offer a model in the app, or stop. Owner, from a signed-in device, never an agent: the list bounds where a conversation can go. */
omniApi.put("/models/offered", async (c) => {
  const o = humanOrigin(c);
  if (!o.human) return c.json({ error: "human_origin_required" }, 403);
  const b = await jsonBody(c);
  const choice = b && typeof b.offered === "boolean" ? parseChoice({ provider: b.provider, model: b.model }) : null;
  if (!choice || isAuto(choice)) return bad(c, "{provider, model, offered}");
  if (b!.offered) {
    try {
      // Only what Hermes lists now: a name typed or left over would be a conversation that fails.
      const known = modelCatalog(await hermes.modelOptions()).some((p) => p.provider === choice.provider && p.models.some((m) => m.model === choice.model));
      if (!known && !isAllowed(choice)) return c.json({ error: "model_unavailable", reason: "model_not_listed" }, 409);
    } catch (e) {
      return hermesFailure(c, e);
    }
  } else if (configuredRoutes().some((r) => r.choice.provider === choice.provider && r.choice.model === choice.model)) {
    return c.json({ error: "model_in_use", detail: "Auto uses this model" }, 409);
  }
  if (!offerModel(choice, b!.offered as boolean)) return c.json({ error: "too_many_models", detail: `at most ${MAX_MODELS}` }, 409);
  omniAudit({ actor: omniConfig.ownerEmail(), via: o.via, action: b!.offered ? "model.offer" : "model.hide", digest: null, status: "ok", error: null });
  return c.json({ provider: choice.provider, model: choice.model, offered: b!.offered });
});

/**
 * "Start new chats on Auto": what a conversation begun here without a choice of its own runs on. Hermes'
 * default stays a real model for everything else. Conversations that exist keep what they have. Owner,
 * never an agent.
 */
omniApi.put("/models/new-chats", async (c) => {
  const o = humanOrigin(c);
  if (!o.human) return c.json({ error: "human_origin_required" }, 403);
  const b = await jsonBody(c);
  if (!b || typeof b.auto !== "boolean" || Object.keys(b).length !== 1) return bad(c, "{auto: true|false}");
  if (b.auto) {
    const refusal = await modelChoiceRefusal(c, AUTO);
    if (refusal) return refusal;
  }
  setNewChatsOnAuto(b.auto);
  omniAudit({ actor: omniConfig.ownerEmail(), via: o.via, action: "model.new-chats", digest: null, status: "ok", error: null });
  return c.json({ newChatsOnAuto: newChatsOnAuto() });
});

// ── model access (omni/model-access.ts, docs/model-access.md) ───────────────

/** The policy, and the AIs to fill it in for, by provider. */
omniApi.get("/model-access", async (c) => {
  const options = await hermes.modelOptions().catch(() => null);
  const ais = new Map<string, { provider: string; name: string; models: string[] }>();
  for (const m of [...modelAllowlist(), ...(options?.current ? [options.current] : [])]) {
    const ai = ais.get(m.provider) ?? { provider: m.provider, name: options?.providers.find((p) => p.slug === m.provider)?.name ?? m.provider, models: [] };
    if (!ai.models.includes(m.model)) ai.models.push(m.model);
    ais.set(m.provider, ai);
  }
  const keepOn = privateRoute()?.choice;
  c.header("Cache-Control", "private, no-store");
  return c.json({
    policy: access.policy(), ais: [...ais.values()], keepDays: access.KEEP_DAYS,
    // Without Auto nothing judges a conversation, so there is nothing to say about private ones.
    auto: autoConfigured() ? { about: PERSONAL_ABOUT, keepOn: keepOn ?? null, choices: configuredRoutes().map((r) => r.choice).filter((m, i, all) => all.findIndex((x) => x.provider === m.provider && x.model === m.model) === i) } : null,
  });
});
omniApi.put("/model-access", async (c) => {
  const o = humanOrigin(c);
  if (!o.human) return c.json({ error: "human_origin_required" }, 403);
  const p = access.parsePolicy(await jsonBody(c));
  if (typeof p === "string") return bad(c, p);
  // Prism's own words, saved unchanged, stay Prism's own.
  if (p.privateChats.about === PERSONAL_ABOUT) p.privateChats.about = null;
  access.savePolicy(p);
  omniAudit({ actor: omniConfig.ownerEmail(), via: o.via, action: "model.access", digest: null, status: "ok", error: null });
  return c.json({ policy: p });
});
/** What the policy as it is now would have held back in the last days. Nothing was held back. */
omniApi.get("/model-access/report", async (c) => {
  const p = access.policy();
  c.header("Cache-Control", "private, no-store");
  const leftOut = omniConfig.privateChats() === "off" ? {} : { leftOut: leftOutReport(access.REPORT_DAYS) };
  return c.json(p ? { ...(await access.report(p, privateRoute()?.choice ?? null)), ...leftOut } : { days: access.REPORT_DAYS, since: null, models: [], examples: [] });
});

omniApi.get("/version", (c) => c.json({ api: OMNI_API_VERSION, minClient: OMNI_MIN_CLIENT }));

/**
 * Is the whole chain up? Asked on demand (one cheap Hermes call); nothing here is a secret.
 *  - `hermes`: `ok`, or the error code a turn would end with (`hermes_unavailable`,
 *    `hermes_auth`, `hermes_timeout`, `hermes_not_configured`).
 *  - `hooks.ready`: the omni-bridge plugin CAN reach the hook routes — a service token is
 *    set and the server trusts loopback (`TRUST_LOCAL`). False → proposals are refused.
 *  - `executors`: who would send an approved draft of each kind, and whether it is on.
 */
omniApi.get("/health", async (c) => {
  let state = "ok";
  try {
    await hermes.listSessions({ limit: 1 });
  } catch (e) {
    state = e instanceof HermesError ? e.code : "internal_error";
  }
  const token = omniConfig.serviceToken();
  const hooks = { serviceToken: !!token && token.length >= 16, trustLocal: config.trustLocal };
  return c.json({
    api: OMNI_API_VERSION,
    hermes: state,
    hooks: { ...hooks, ready: hooks.serviceToken && hooks.trustLocal },
    executors: Object.fromEntries(APPROVAL_KINDS.map((k) => [k, executorFor(k)])),
    runningTurns: liveTurnCount(),
    // What is already known about the voice engines; asking here never causes a synthesis.
    voice: await voiceEngineHealth(false),
    checkedAt: new Date().toISOString(),
  });
});

omniApi.get("/threads", async (c) => {
  const states = (c.req.query("state") ?? "").split(",").filter(Boolean);
  if (states.some((s) => !(THREAD_STATES as readonly string[]).includes(s))) return bad(c, `state: ${THREAD_STATES.join(",")}`);
  const raw = (c.req.query("q") ?? "").trim().slice(0, 200);
  const q = raw.toLowerCase();
  // What was SAID matches too (the gateway's full-text index), with the passage that matched.
  let said = new Map<string, string>();
  if (q) {
    try {
      said = searchThreadText(raw);
    } catch {
      console.error("[omni] thread search failed; matching titles only");
    }
  }
  const local = new Map(listThreads(500).map((t) => [t.id, t]));
  await warmRoomLabels();
  let sessions: HermesSession[] = [];
  let hermesState: "ok" | "unavailable" = "ok";
  // Only a COMPLETE list proves a session is missing; a truncated one (or none) proves nothing.
  let complete = false;
  try {
    const l = await hermes.listSessions({ limit: 200 });
    sessions = l.sessions;
    complete = !l.hasMore;
  } catch (e) {
    if (e instanceof HermesError && e.code === "hermes_not_configured") return hermesFailure(c, e);
    hermesState = "unavailable";
  }
  const seen = new Set<string>();
  const out: Array<Record<string, unknown>> = [];
  for (const s of sessions) {
    if (!s?.id || !SESSION_ID_RE.test(s.id) || seen.has(s.id)) continue;
    seen.add(s.id);
    out.push(threadView(local.get(s.id) ?? null, s));
  }
  // The gateway's own threads that Hermes did not list. Its list leaves out ARCHIVED sessions
  // (and Hermes archives old ones by itself), so absence proves nothing: each is asked for by
  // id, and only Hermes' own "no such session" makes it `gone`. A thread with a turn running
  // in this process is alive whatever Hermes says. Without a complete list nothing is asked.
  const wantArchived = c.req.query("archived") === "1";
  const missing = [...local.values()].filter((t) => !seen.has(t.id));
  const ask = complete ? missing.filter((t) => !activeTurn(t.id) && (wantArchived || !t.archived)).slice(0, GONE_LOOKUPS) : [];
  const found = new Map(await Promise.all(ask.map(async (t) => [t.id, await sessionPresence(t.id)] as const)));
  for (const t of missing) {
    seen.add(t.id);
    const p = found.get(t.id);
    out.push(threadView(t, p && p !== "gone" && p !== "unknown" ? p : null, p === "gone"));
  }
  // A search reaches past the recent list: an older conversation whose words match is looked up.
  const older = [...said.keys()].filter((id) => !seen.has(id) && SESSION_ID_RE.test(id)).slice(0, GONE_LOOKUPS);
  if (older.length && hermesState === "ok") {
    const more = await Promise.all(older.map(async (id) => [id, await sessionPresence(id)] as const));
    for (const [id, p] of more) {
      if (p === "gone" || p === "unknown") continue;
      out.push(threadView(getThread(id), p));
    }
  }
  const filtered = out
    .filter((t) => !t.archived || c.req.query("archived") === "1")
    .filter((t) => !states.length || states.includes(t.state as string))
    .filter((t) => !q || said.has(t.id as string) || `${t.title ?? ""} ${t.preview ?? ""}`.toLowerCase().includes(q))
    .map((t) => {
      const snippet = q ? said.get(t.id as string) : undefined;
      // The row's second line shows where the words were found (older apps read `preview`).
      return snippet ? { ...t, preview: snippet, match: snippet } : t;
    })
    .sort((a, b) => Number(b.pinned) - Number(a.pinned) || String(b.lastActivityAt ?? "").localeCompare(String(a.lastActivityAt ?? "")));
  return c.json({ threads: filtered, next: null, hermes: hermesState });
});

const SOURCES = ["text", "voice", "nudge", "prism"] as const;
const NOTE_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;
function noteIdsOf(v: unknown): string[] | null {
  if (v === undefined || v === null) return [];
  if (!Array.isArray(v) || v.length > 20 || v.some((x) => typeof x !== "string" || !NOTE_ID_RE.test(x))) return null;
  return v as string[];
}
function idemKeyOf(c: Context): string | null | false {
  const k = c.req.header("idempotency-key");
  if (k === undefined) return null;
  return IDEMPOTENCY_KEY_RE.test(k) ? k : false;
}

// ── attachments (omni/uploads.ts) ───────────────────────────────────────────

const uploadFailure = (c: Context, e: unknown): Response => {
  if (e instanceof UploadError) return c.json({ error: e.code, detail: e.message }, e.status);
  console.error(`[omni] upload: ${(e as Error)?.message}`);
  return c.json({ error: "internal_error" }, 500);
};

/**
 * A turn's attachments, checked and read — or the refusal to answer with. Refused before anything is sent:
 * an upload that is gone (422 `attachment_not_found`), too many or too much (422 / 413), and a model that
 * cannot read pictures (422 `model_no_vision`): Hermes would drop the picture and answer as if none was sent.
 */
async function turnAttachments(c: Context, ids: string[], thread: Pick<ThreadRow, "modelChoice"> & Partial<Pick<ThreadRow, "autoState">> | null): Promise<{ rows: UploadRow[]; images: string[] } | Response> {
  if (!ids.length) return { rows: [], images: [] };
  try {
    const rows = resolveAttachments(ids);
    // Only pictures need a model that sees: a document is read by the agent's file tool on any model.
    const model = !rows.some(isImage)
      ? null
      : isAuto(thread?.modelChoice)
        ? await autoModelForAttachments({ autoState: thread?.autoState ?? null }, () => hermes.modelOptions())
        : await modelForAttachments(thread, () => hermes.modelOptions());
    if (model && !readsImages(model)) {
      return c.json({ error: "model_no_vision", detail: `${model.model} cannot read pictures. Choose another model for this conversation, or remove the picture.`, model }, 422);
    }
    return { rows, images: await attachmentDataUrls(rows) };
  } catch (e) {
    return uploadFailure(c, e);
  }
}

/** One picture or document for a message, as multipart/form-data (the file part's name is free). 201 `{id, name, mime,
 *  size, kind}` (`kind`: `image` or `file`); 400 not multipart / no file; 413 a picture over 5 MB, a document over 25 MB;
 *  415 neither a picture by its bytes nor an allowed document by extension and content; 429 a third upload at once. */
omniApi.post("/uploads", async (c) => {
  const retry = consumeRateLimit("omni-upload", 60, 60_000);
  if (retry !== null) {
    c.header("Retry-After", String(retry));
    return c.json({ error: "rate_limited", retryAfter: retry }, 429);
  }
  try {
    return c.json(uploadView(await receiveUpload(c.req.raw)), 201);
  } catch (e) {
    if (e instanceof UploadError && e.status === 429) c.header("Retry-After", "1");
    return uploadFailure(c, e);
  }
});

/** The picture itself (the app's thumbnails). 404 unknown, removed or expired. */
omniApi.get("/uploads/:id", (c) => {
  const id = c.req.param("id") ?? "";
  const row = isUploadId(id) ? getUpload(id) : null;
  if (!row || row.expiredAt || !existsSync(uploadPath(row))) return c.json({ error: "not_found", ...(row?.expiredAt ? { expired: true } : {}) }, 404);
  const body = Readable.toWeb(createReadStream(uploadPath(row))) as unknown as ReadableStream;
  return new Response(body, {
    headers: {
      "Content-Type": row.mime,
      "Content-Length": String(row.size),
      "Cache-Control": "private, no-store",
      "X-Content-Type-Options": "nosniff",
      "Content-Security-Policy": "default-src 'none'; sandbox",
      "Content-Disposition": isImage(row) ? "inline" : "attachment",
    },
  });
});

/** Remove an upload that was not sent. 409 `attached` once it belongs to a message (it expires on its own). */
omniApi.delete("/uploads/:id", (c) => {
  const id = c.req.param("id") ?? "";
  const r = isUploadId(id) ? deleteUnsentUpload(id) : "not_found";
  if (r === "not_found") return c.json({ error: "not_found" }, 404);
  if (r === "attached") return c.json({ error: "attached", detail: "this attachment was sent with a message" }, 409);
  return c.json({ ok: true });
});

/**
 * May a conversation be set to this model now? Null = yes. Otherwise the refusal: no allowlist (409
 * `model_choice_off`), not on it (400 `model_not_allowed`), or on it but Hermes cannot reach it (409
 * `model_unavailable` + `reason`). One rule for choosing a model in a conversation and for starting one on it.
 */
async function modelChoiceRefusal(c: Context, choice: { provider: string; model: string }): Promise<Response | null> {
  if (!modelAllowlist().length) return c.json({ error: "model_choice_off" }, 409);
  // Auto: only when routes are configured and the local one (privacy) is reachable now.
  if (isAuto(choice)) {
    if (!autoConfigured()) return c.json({ error: "model_not_allowed" }, 400);
    try {
      const entry = autoMenuEntry(await hermes.modelOptions());
      if (!entry?.available) return c.json({ error: "model_unavailable", reason: "auto_local_unavailable" }, 409);
    } catch (e) {
      return hermesFailure(c, e);
    }
    return null;
  }
  if (!isAllowed(choice)) return c.json({ error: "model_not_allowed" }, 400);
  try {
    const entry = modelMenu(await hermes.modelOptions()).find((m) => m.provider === choice.provider && m.model === choice.model);
    if (!entry?.available) return c.json({ error: "model_unavailable", ...(entry?.reason ? { reason: entry.reason } : {}) }, 409);
  } catch (e) {
    return hermesFailure(c, e);
  }
  return null;
}

omniApi.post("/threads", async (c) => {
  const b = await jsonBody(c);
  if (!b) return bad(c, "a JSON object body is required");
  const prompt = typeof b.prompt === "string" ? b.prompt.trim() : "";
  const attachmentIds = attachmentIdsOf(b.attachmentIds);
  if (!attachmentIds) return bad(c, "attachmentIds: up to 9 upload ids");
  // A message may be attachments alone.
  if ((!prompt && !attachmentIds.length) || prompt.length > 100_000) return bad(c, "prompt: 1–100000 characters");
  // A title the app sends (a task's name) is the thread's name. Otherwise the thread is named by
  // the agent: Hermes' titler names an untitled session from its first exchange — a title set
  // here would stop it. Until then the first words of the prompt stand in (`auto_title`).
  const chosen = typeof b.title === "string" && b.title.trim() ? b.title.trim().slice(0, 200) : null;
  const fallback = prompt.replace(/\s+/g, " ").slice(0, 80) || "Attachment";
  const objective = typeof b.objective === "string" ? b.objective.slice(0, 2000) : null;
  const taskNoteId = typeof b.taskNoteId === "string" && NOTE_ID_RE.test(b.taskNoteId) ? b.taskNoteId : b.taskNoteId == null ? null : undefined;
  if (taskNoteId === undefined) return bad(c, "taskNoteId: a note id");
  const source = b.source === undefined ? "text" : b.source;
  if (typeof source !== "string" || !(SOURCES as readonly string[]).includes(source)) return bad(c, `source: ${SOURCES.join("|")}`);
  const ids = noteIdsOf(b.noteIds);
  if (!ids) return bad(c, "noteIds: up to 20 note ids");
  const spoken = spokenOf(b.spoken);
  if (spoken === null) return bad(c, "spoken: boolean");
  // `modelProvider` + `model`: the model this conversation starts on (the New Chat box's chip). Both or
  // neither; checked like a model chosen in a conversation. Absent = the owner's default: Auto if new chats
  // start on it, else Hermes'. Auto as the default is not checked here: with the local model down it still
  // answers what is not private, and refuses the rest itself.
  const asked = b.modelProvider === undefined && b.model === undefined ? null : parseChoice({ provider: b.modelProvider, model: b.model });
  if (asked === undefined) return bad(c, "modelProvider and model: both strings, or neither");
  if (asked) {
    const refused = await modelChoiceRefusal(c, asked);
    if (refused) return refused;
  }
  if ((b.effort != null && !isEffort(b.effort)) || (b.fast !== undefined && typeof b.fast !== "boolean")) return bad(c, `effort: ${EFFORTS.join("|")}; fast: boolean`);
  const startOn = asked ?? defaultChoice();
  // A picture is judged against the model the conversation will run on.
  const attached = await turnAttachments(c, attachmentIds, startOn ? { modelChoice: startOn } : null);
  if (attached instanceof Response) return attached;
  const id = newId("omni");
  try {
    await hermes.createSession({ id, ...(chosen ? { title: chosen } : {}) });
  } catch (e) {
    return hermesFailure(c, e);
  }
  const thread = ensureThread({ id, title: chosen, autoTitle: chosen ? null : fallback, objective, taskNoteId, source });
  // Stored before the first turn starts: that turn reads the thread's choice and sends it with the model lock.
  if (startOn) setThreadModel(id, startOn);
  if (b.effort || b.fast) setThreadTuning(id, { effort: b.effort as Effort | undefined, fast: b.fast as boolean | undefined });
  const r = startTurn(id, withAttachments(withSpokenGuidance(withNotes(prompt, taskNoteId ? [taskNoteId, ...ids] : ids), spoken), attached.rows), null, attached.images);
  if ("turn" in r) markAttached(attached.rows, id, r.turn.id);
  if ("turn" in r && watchTokens(c)?.has("reply")) answerShowsOnWatch(r.turn.id);
  if ("turn" in r && humanOrigin(c).human) recordProactiveOwnerTurn(omniConfig.ownerEmail(), id, r.turn.id);
  publishNotice({ type: "thread", id, op: "created" });
  return c.json({ thread: threadView(getThread(id) ?? thread, null), turnId: "turn" in r ? r.turn.id : null }, 201);
});

function threadIdParam(c: Context): string | null {
  const id = c.req.param("id") ?? "";
  return SESSION_ID_RE.test(id) ? id : null;
}

/** A Hermes message for the app: role + text + time; tool rows keep only the tool name.
 *  Left out: Hermes' model-only rows (`display_kind: hidden`), and assistant rows with no
 *  text — the carrier of a tool call, or Hermes' `(empty)` placeholder for a blank answer. */
function messageView(m: HermesMessage): Record<string, unknown> | null {
  if (!m || typeof m.role !== "string" || m.display_kind === "hidden") return null;
  const text = typeof m.content === "string" ? m.content : Array.isArray(m.content) ? m.content.map((p) => (p && typeof p === "object" && typeof (p as { text?: unknown }).text === "string" ? (p as { text: string }).text : "")).join("") : "";
  if (m.role === "tool") return { id: m.id ?? null, role: "tool", toolName: typeof m.tool_name === "string" ? bareToolName(m.tool_name) : null, at: tsIso(m.timestamp ?? null) };
  if (m.role !== "user" && m.role !== "assistant") return null;
  if (m.role === "assistant" && (!text.trim() || text.trim() === "(empty)")) return null;
  const wake = wakeNotice(m.role, text, m.display_kind);
  if (wake) return { id: m.id ?? null, role: "notice", text: wake.text, at: tsIso(m.timestamp ?? null), wakeKey: wake.key };
  if (m.role === "assistant") return { id: m.id ?? null, role: m.role, text, at: tsIso(m.timestamp ?? null) };
  // The owner's words only: the attachments line and the voice guide are for the agent. The attachments the
  // line names come back as `attachments` (an expired one is marked, so the app can say so).
  const own = splitAttachments(text);
  return { id: m.id ?? null, role: m.role, text: m.role === "user" ? stripNotes(stripSpokenGuidance(own.text)) : stripSpokenGuidance(own.text), at: tsIso(m.timestamp ?? null), ...(own.ids.length ? { attachments: attachmentViews(own.ids) } : {}) };
}
/** The transcript for the app. A wake Hermes re-delivered (it retries one it thinks failed)
 *  is shown once: the first delivery is the news, a repeat is noise. */
function transcriptView(messages: HermesMessage[]): Array<Record<string, unknown>> {
  const seen = new Set<string>();
  const out: Array<Record<string, unknown>> = [];
  for (const m of messages) {
    const v = messageView(m);
    if (!v) continue;
    const { wakeKey, ...view } = v as Record<string, unknown> & { wakeKey?: string };
    if (wakeKey) {
      if (seen.has(wakeKey)) continue;
      seen.add(wakeKey);
    }
    out.push(view);
  }
  return out;
}

omniApi.get("/threads/:id", async (c) => {
  const id = threadIdParam(c);
  if (!id) return c.json({ error: "not_found" }, 404);
  const nonmarking = c.req.query("read") === "0";
  const readSequence = getThread(id)?.eventSeq ?? 0;
  let session: HermesSession;
  let messages: HermesMessage[];
  try {
    [session, messages] = await Promise.all([hermes.getSession(id), hermes.getMessages(id, { limit: 200 }), warmRoomLabels()]);
  } catch (e) {
    // The gateway still has its row but Hermes has no such session: say so (the app shows
    // "no longer available" and can remove it), still as the documented 404 `not_found`.
    if (e instanceof HermesError && e.code === "not_found" && getThread(id)) return c.json({ error: "not_found", detail: "the agent no longer has this conversation", gone: true }, 404);
    return hermesFailure(c, e);
  }
  const t = getThread(id);
  if (!nonmarking && t && t.unread) updateThread(id, { unread: 0 });
  expireApprovals();
  return c.json({
    thread: { ...threadView(getThread(id), session), ...(nonmarking ? { lastSeq: readSequence } : {}) },
    messages: [...transcriptView(messages), ...proactiveMessages(omniConfig.ownerEmail(), id), ...routineMessages(omniConfig.ownerEmail(), id)].sort((a,b)=>String(a?.at??"").localeCompare(String(b?.at??""))),
    cards: threadCards(id),
    itemCards: (settleCardDrafts(omniConfig.ownerEmail()), cardsByThread(omniConfig.ownerEmail(), id)).map((x) => cardView(x)),
    approvals: threadApprovals(id).map(approvalView),
    activeTurnId: activeTurn(id)?.id ?? null,
  });
});

// Acknowledge only the snapshot displayed by a native client. New events remain unread.
omniApi.post("/threads/:id/read", async (c) => {
  const id = threadIdParam(c);
  if (!id) return c.json({ error: "not_found" }, 404);
  const b = await jsonBody(c);
  if (!b || !Number.isSafeInteger(b.throughSeq) || Number(b.throughSeq) < 0) return bad(c, "throughSeq: a nonnegative event sequence");
  const thread = getThread(id);
  if (!thread) return c.json({ error: "not_found" }, 404);
  if (Number(b.throughSeq) > thread.eventSeq) return bad(c, "throughSeq: a displayed event sequence");
  const acknowledged = Number(b.throughSeq) === thread.eventSeq;
  if (acknowledged) updateThread(id, { unread: 0 });
  return c.json({ acknowledged });
});

omniApi.patch("/threads/:id", async (c) => {
  const id = threadIdParam(c);
  if (!id) return c.json({ error: "not_found" }, 404);
  const b = await jsonBody(c);
  if (!b) return bad(c, "a JSON object body is required");
  const unknown = Object.keys(b).filter((k) => !["title", "pinned", "archived", "state", "unread", "model", "private", "effort", "fast"].includes(k));
  if (unknown.length) return bad(c, `unsupported fields: ${unknown.join(", ")}`);
  if (b.title !== undefined && (typeof b.title !== "string" || b.title.length > 200)) return bad(c, "title: ≤200 characters");
  for (const f of ["pinned", "archived", "unread", "private", "fast"]) if (b[f] !== undefined && typeof b[f] !== "boolean") return bad(c, `${f}: boolean`);
  if (b.state !== undefined && (typeof b.state !== "string" || !(THREAD_STATES as readonly string[]).includes(b.state))) return bad(c, `state: ${THREAD_STATES.join("|")}`);
  // `model`: this conversation's model, `{provider, model}` from the allowlist, or null for
  // Hermes' default. Stored here only; Hermes' configuration is never touched.
  if (b.effort !== undefined && b.effort !== null && !isEffort(b.effort)) return bad(c, `effort: ${EFFORTS.join("|")} or null`);
  const choice = b.model === undefined ? undefined : parseChoice(b.model);
  if (b.model !== undefined && choice === undefined) return bad(c, "model: {provider, model} or null");
  if (choice) {
    const refused = await modelChoiceRefusal(c, choice);
    if (refused) return refused;
  }
  const keepsPrivate = omniConfig.privateChats() === "on";
  // `private`: the owner's own word on who may read it. An agent may not open a conversation up.
  if (b.private !== undefined) {
    if (!keepsPrivate) return c.json({ error: "private_chats_off" }, 409);
    if (!humanOrigin(c).human) return c.json({ error: "human_origin_required" }, 403);
    if (activeTurn(id)) return c.json({ error: "conflict", detail: "a turn is running" }, 409);
    await access.accessSettled();
  }
  // Switching hands the whole conversation to the model: not to one that may not read it. (Auto keeps it where it may.)
  if (keepsPrivate && choice !== undefined && !isAuto(choice) && b.private !== false) {
    const reader = choice ?? (await hermes.modelOptions().catch(() => null))?.current;
    if (reader && access.mustNotRead(id, reader, privateRoute()?.choice ?? null)) return c.json({ error: "chat_private", detail: "This conversation is private and that model may not read it." }, 409);
  }
  let session: HermesSession | null = null;
  try {
    session = await hermes.getSession(id);
    const hp: { title?: string; pinned?: boolean; archived?: boolean } = {};
    if (typeof b.title === "string") hp.title = b.title;
    if (typeof b.pinned === "boolean") hp.pinned = b.pinned;
    if (typeof b.archived === "boolean") hp.archived = b.archived;
    // A title Hermes will not take (it wants them unique, ≤ 100 characters) stays the
    // gateway's own: the app's title is the row here, not Hermes'.
    if (Object.keys(hp).length) session = (await hermes.patchSession(id, hp)).session ?? session;
    presence.delete(id);
  } catch (e) {
    // Hermes no longer has the session but the gateway has its own row: the change is made
    // to that row only — this is how the app removes a dead thread from its list
    // (`{archived: true}`). Nothing is created for an id neither side knows.
    const gone = e instanceof HermesError && e.code === "not_found" && !!getThread(id);
    if (!gone) return hermesFailure(c, e);
    session = null;
  }
  const gone = session === null;
  if (!gone) ensureThread({ id, autoTitle: session?.title ?? null, source: "hermes", state: "conversation" });
  const t = updateThread(id, {
    title: typeof b.title === "string" ? b.title : undefined,
    pinned: b.pinned as boolean | undefined,
    archived: b.archived as boolean | undefined,
    state: b.state as ThreadState | undefined,
    unread: b.unread === false ? 0 : b.unread === true ? 1 : undefined,
  });
  let chosen = choice !== undefined && t ? setThreadModel(id, choice) : t;
  // The faster mode costs more and belongs to the model it was chosen for: another model starts without it.
  if (choice !== undefined && b.fast === undefined) b.fast = false;
  if (chosen && (b.effort !== undefined || b.fast !== undefined)) chosen = setThreadTuning(id, { effort: b.effort as Effort | null | undefined, fast: b.fast as boolean | undefined });
  if (typeof b.private === "boolean" && chosen) {
    access.markChat(id, b.private);
    if (b.private) keepPrivate(id);
    omniAudit({ actor: omniConfig.ownerEmail(), via: requestVia(c), action: b.private ? "chat.private" : "chat.open", threadId: id, digest: null, status: "ok", error: null });
    chosen = getThread(id);
  }
  return c.json({ thread: threadView(chosen, session, gone) });
});

/** A private conversation goes on with the model private ones stay on, unless its own may read it (Auto sees to itself). */
function keepPrivate(id: string): void {
  const to = privateRoute()?.choice;
  const own = getThread(id)?.modelChoice;
  if (to && !isAuto(own) && (!own || access.mustNotRead(id, own, to))) setThreadModel(id, to);
}
/** What the other model is asked: it reads the conversation, so the question itself is in it already. */
const ASK_AGAIN = "Please answer my last question again, this time with my private notes.";

/**
 * Take the offer: the last question goes to the model private conversations stay on, in the same
 * conversation, which is private from here. `turnId` = the answer the offer was shown under.
 */
omniApi.post("/threads/:id/ask-private", async (c) => {
  const id = threadIdParam(c);
  if (!id || !getThread(id)) return c.json({ error: "not_found" }, 404);
  if (!humanOrigin(c).human) return c.json({ error: "human_origin_required" }, 403);
  const key = idemKeyOf(c);
  if (key === false) return bad(c, "Idempotency-Key: 8–200 characters of [A-Za-z0-9._:-]");
  const b = await jsonBody(c);
  if (typeof b?.turnId !== "string") return bad(c, "turnId: the turn the offer was shown under");
  // The same tap sent again: the turn it started.
  const prior = key ? turnByKey(id, key) : null;
  if (prior) return c.json({ turnId: prior.id, status: prior.status });
  const to = offerFor(id);
  if (!to || to.turnId !== b.turnId) return c.json({ error: "offer_gone" }, 409);
  const refused = await modelChoiceRefusal(c, { provider: to.provider, model: to.model });
  if (refused) return refused;
  await access.accessSettled();
  if (activeTurn(id)) return c.json({ error: "conflict", detail: "a turn is already running" }, 409);
  access.markChat(id, true);
  keepPrivate(id);
  offerTaken(to.turnId);
  const r = startTurn(id, ASK_AGAIN, key);
  if (!("turn" in r)) return c.json({ error: "conflict" }, 409);
  recordProactiveOwnerTurn(omniConfig.ownerEmail(), id, r.turn.id);
  return c.json({ turnId: r.turn.id, status: "running", thread: threadView(getThread(id), null) }, 202);
});

/** Take the retry: the message its model refused goes, as it was, to the local model, and the conversation stays there. */
omniApi.post("/threads/:id/retry", async (c) => {
  const id = threadIdParam(c);
  if (!id || !getThread(id)) return c.json({ error: "not_found" }, 404);
  if (!humanOrigin(c).human) return c.json({ error: "human_origin_required" }, 403);
  const key = idemKeyOf(c);
  if (key === false) return bad(c, "Idempotency-Key: 8–200 characters of [A-Za-z0-9._:-]");
  const b = await jsonBody(c);
  if (typeof b?.turnId !== "string") return bad(c, "turnId: the turn that was refused");
  const prior = key ? turnByKey(id, key) : null;
  if (prior) return c.json({ turnId: prior.id, status: prior.status });
  const to = retryFor(id);
  if (!to || to.turnId !== b.turnId) return c.json({ error: "offer_gone" }, 409);
  const choice = { provider: to.provider, model: to.model };
  const no = await modelChoiceRefusal(c, choice);
  if (no) return no;
  if (activeTurn(id)) return c.json({ error: "conflict", detail: "a turn is already running" }, 409);
  const thread = getThread(id)!;
  // On Auto it stays on Auto, which keeps a conversation with the local model once it has worked there.
  if (isAuto(thread.modelChoice)) setThreadAutoState(id, { personal: thread.autoState?.personal ?? false, current: "local", last: { option: "local", ...choice, reason: "retry", at: Date.now() } });
  else setThreadModel(id, choice);
  const r = retryRefused(id, key);
  if (!r || !("turn" in r)) return c.json({ error: "conflict" }, 409);
  recordProactiveOwnerTurn(omniConfig.ownerEmail(), id, r.turn.id);
  return c.json({ turnId: r.turn.id, status: "running", thread: threadView(getThread(id), null) }, 202);
});

/**
 * A summary to start a new conversation with another model from: written by the model private ones stay on,
 * without what the owner keeps private. It is only returned: the owner reads and edits it before anything is sent.
 */
omniApi.post("/threads/:id/summary", async (c) => {
  const id = threadIdParam(c);
  if (!id || !getThread(id)) return c.json({ error: "not_found" }, 404);
  if (omniConfig.privateChats() !== "on") return c.json({ error: "private_chats_off" }, 409);
  if (!humanOrigin(c).human) return c.json({ error: "human_origin_required" }, 403);
  let messages: HermesMessage[];
  try {
    messages = await hermes.getMessages(id, { limit: 200 });
  } catch (e) {
    return hermesFailure(c, e);
  }
  const text = await workSummary(messages, c.req.raw.signal).catch(() => null);
  c.header("Cache-Control", "private, no-store");
  return text ? c.json({ text }) : c.json({ error: "summary_unavailable", detail: "The local model could not write a summary." }, 409);
});

omniApi.post("/threads/:id/turns", async (c) => {
  const id = threadIdParam(c);
  if (!id) return c.json({ error: "not_found" }, 404);
  const key = idemKeyOf(c);
  if (key === false) return bad(c, "Idempotency-Key: 8–200 characters of [A-Za-z0-9._:-]");
  const b = await jsonBody(c);
  if (!b) return bad(c, "a JSON object body is required");
  const text = typeof b.text === "string" ? b.text.trim() : "";
  const attachmentIds = attachmentIdsOf(b.attachmentIds);
  if (!attachmentIds) return bad(c, "attachmentIds: up to 9 upload ids");
  // A message may be attachments alone.
  if ((!text && !attachmentIds.length) || text.length > 100_000) return bad(c, "text: 1–100000 characters");
  const ids = noteIdsOf(b.noteIds);
  if (!ids) return bad(c, "noteIds: up to 20 note ids");
  const spoken = spokenOf(b.spoken);
  if (spoken === null) return bad(c, "spoken: boolean");
  if (!getThread(id)) {
    // A Hermes session started elsewhere (Telegram, Buzz, the Hermes desktop): adopt it.
    try {
      const s = await hermes.getSession(id);
      ensureThread({ id, autoTitle: s.title ?? null, source: "hermes", state: "conversation" });
    } catch (e) {
      return hermesFailure(c, e);
    }
  }
  const preparation = (await proactiveContext(omniConfig.ownerEmail(), id)) + routineContext(omniConfig.ownerEmail(), id);
  const boundSource = getThread(id)?.taskNoteId;
  const attached = await turnAttachments(c, attachmentIds, getThread(id));
  if (attached instanceof Response) return attached;
  const r = startTurn(id, withAttachments(withSpokenGuidance(withNotes(text, boundSource ? [...new Set([boundSource, ...ids])] : ids) + preparation, spoken), attached.rows), key, attached.images);
  if ("turn" in r) markAttached(attached.rows, id, r.turn.id);
  if ("turn" in r && watchTokens(c)?.has("reply")) answerShowsOnWatch(r.turn.id);
  if ("turn" in r && humanOrigin(c).human) recordProactiveOwnerTurn(omniConfig.ownerEmail(), id, r.turn.id);
  if ("active" in r) return c.json({ error: "conflict", detail: "a turn is already running", turnId: r.active.id }, 409);
  if ("replay" in r) {
    c.header("Idempotent-Replayed", "true");
    return c.json({ turnId: r.replay.id, status: r.replay.status });
  }
  return c.json({ turnId: r.turn.id, status: "running" }, 202);
});

const seqParam = (v: string | undefined): number => {
  const n = Number(v);
  return Number.isInteger(n) && n >= 0 ? n : 0;
};
let openStreams = 0;

omniApi.get("/threads/:id/stream", (c) => {
  const id = threadIdParam(c);
  if (!id || !getThread(id)) return c.json({ error: "not_found" }, 404);
  if (openStreams >= omniConfig.maxStreams()) return c.json({ error: "too_many_streams" }, 429);
  const after = Math.max(seqParam(c.req.query("after")), seqParam(c.req.header("last-event-id")));
  openStreams++;
  return streamSSE(c, async (stream) => {
    let chain: Promise<unknown> = Promise.resolve();
    let lastSeq = after;
    let finished = false;
    let replaying = true;
    let resolveDone: () => void = () => {};
    const done = new Promise<void>((r) => (resolveDone = r));
    const finish = () => {
      finished = true;
      resolveDone();
    };
    const write = (m: ThreadMessage) => {
      if (finished) return;
      if (m.seq != null) {
        if (m.seq <= lastSeq) return;
        lastSeq = m.seq;
        const data = JSON.stringify({ seq: m.seq, turnId: m.turnId, ...m.event });
        chain = chain.then(() => stream.writeSSE({ id: String(m.seq), event: m.event.t, data })).catch(() => {});
        // The turn's last event is the `status` that follows its `result`. Only a LIVE
        // event may end the stream: while replaying, an earlier turn's `status` is history,
        // and closing on it would cut the replay short (the end of the replay is judged
        // once, below).
        if (!replaying && m.event.t === "status" && m.turnId && getTurn(m.turnId)?.status !== "running" && !activeTurn(id)) finish();
      } else {
        chain = chain.then(() => stream.writeSSE({ event: m.event.t, data: JSON.stringify({ turnId: m.turnId, ...m.event }) })).catch(() => {});
      }
    };
    const buffered: ThreadMessage[] = [];
    const unsub = subscribeThread(id, (m) => (replaying ? buffered.push(m) : write(m)));
    for (const e of eventsAfter(id, after)) write({ seq: e.seq, turnId: e.turnId, event: e.payload as unknown as ThreadMessage["event"] });
    replaying = false;
    for (const m of buffered) write(m);
    if (!finished && !activeTurn(id)) finish();
    const ping = setInterval(() => {
      chain = chain.then(() => stream.write(": ping\n\n")).catch(() => {});
    }, 25_000);
    ping.unref?.();
    stream.onAbort(finish);
    await done;
    clearInterval(ping);
    unsub();
    openStreams--;
    await chain;
  });
});

omniApi.post("/turns/:id/cancel", (c) => {
  const t = getTurn(c.req.param("id") ?? "");
  if (!t) return c.json({ error: "not_found" }, 404);
  if (t.status !== "running") return c.json({ turnId: t.id, status: t.status });
  if (!cancelTurn(t.id)) return c.json({ error: "conflict", detail: "the turn is not running in this server process" }, 409);
  return c.json({ turnId: t.id, status: "cancelling" }, 202);
});

// ── owner-wide change channel ──────────────────────────────────────────────

omniApi.get("/events", (c) => {
  if (openStreams >= omniConfig.maxStreams()) return c.json({ error: "too_many_streams" }, 429);
  openStreams++;
  return streamSSE(c, async (stream) => {
    let chain: Promise<unknown> = stream.write(": connected\n\n");
    let resolveDone: () => void = () => {};
    const done = new Promise<void>((r) => (resolveDone = r));
    const unsub = subscribeNotices((n) => {
      chain = chain.then(() => stream.writeSSE({ event: n.type, data: JSON.stringify(n) })).catch(() => {});
    });
    const ping = setInterval(() => {
      chain = chain.then(() => stream.write(": ping\n\n")).catch(() => {});
    }, 25_000);
    ping.unref?.();
    // Connections are recycled (like /api/events) so a revoked device does not keep a channel open.
    const recycle = setTimeout(resolveDone, 15 * 60_000);
    recycle.unref?.();
    stream.onAbort(() => resolveDone());
    await done;
    clearInterval(ping);
    clearTimeout(recycle);
    unsub();
    openStreams--;
    await chain;
  });
});

// ── approvals ───────────────────────────────────────────────────────────────

const STATUSES: ApprovalStatus[] = ["pending", "approved", "sent", "failed", "unknown", "expired", "cancelled", "revised"];

omniApi.get("/approvals", async (c) => {
  const st = c.req.query("status");
  if (st && !STATUSES.includes(st as ApprovalStatus)) return bad(c, `status: ${STATUSES.join("|")}`);
  expireApprovals();
  const list = listApprovals(omniConfig.ownerEmail(), (st as ApprovalStatus) ?? null);
  // Who is on each item a pending draft answers, so the app can mark anyone new ("New recipient").
  await warmOriginalRecipients(omniConfig.ownerEmail(), list.filter((a) => a.status === "pending"));
  await warmRoomLabels();
  return c.json({ approvals: list.map(approvalView) });
});

omniApi.get("/approvals/:id", async (c) => {
  expireApprovals();
  const a = getApproval(omniConfig.ownerEmail(), c.req.param("id") ?? "");
  if (a) await Promise.all([warmOriginalRecipients(omniConfig.ownerEmail(), [a]), warmRoomLabels()]);
  return a ? c.json({ approval: approvalView(a) }) : c.json({ error: "not_found" }, 404);
});

/** Human origin = a session or device credential, not self-downgraded to agent. */
function humanOrigin(c: Context): { via: string; human: boolean; device: string | null } {
  const via = requestVia(c);
  const downgrade = (c.req.header("x-prism-action-origin") ?? "").toLowerCase() === "agent";
  const actor = resolveActor(c);
  return { via, human: (via === "session" || via === "device") && !downgrade, device: actor.kind === "user" ? (actor.deviceId ?? null) : null };
}
const DIGEST_RE = /^[a-f0-9]{64}$/;

/** Edit: replace the payload (the person saw `digest`) → a NEW pending approval with a new digest. */
omniApi.put("/approvals/:id", async (c) => {
  const owner = omniConfig.ownerEmail();
  const o = humanOrigin(c);
  if (!o.human) return c.json({ error: "human_origin_required" }, 403);
  // An edit becomes the draft that is sent: the same device rule as a send.
  if (o.via !== "device") return c.json({ error: "device_required", detail: "edit and approve sends in the Omni app on a signed-in device" }, 403);
  const b = await jsonBody(c);
  if (!b) return bad(c, "a JSON object body is required");
  expireApprovals();
  const a = getApproval(owner, c.req.param("id") ?? "");
  if (!a) return c.json({ error: "not_found" }, 404);
  const seen = typeof b.digest === "string" ? b.digest : b.payloadHash;
  if (typeof seen !== "string" || !DIGEST_RE.test(seen)) return bad(c, "digest: the 64-hex digest of the draft you edited");
  if (a.status !== "pending") return c.json({ error: a.status === "expired" ? "expired" : "already_decided", status: a.status }, a.status === "expired" ? 410 : 409);
  if (seen !== a.digest) return c.json({ error: "digest_mismatch", detail: "the draft changed since it was shown" }, 409);
  // A paused tool call is approved as written or not at all: Hermes is holding that exact call.
  if (a.kind === "command") return bad(c, "a command cannot be edited: deny it and ask for another");
  if (SERVER_ONLY_KINDS.includes(a.kind)) return bad(c, "a sign-in request cannot be edited: approve or deny it");
  // A Comms draft's picture is kept by naming it again ({attachmentId}, re-bound below), never
  // dropped by an edit: the owner discards the draft instead.
  const edited = b.payload && typeof b.payload === "object" ? (b.payload as Record<string, unknown>) : null;
  if (draftMediaOf(a.payload) && edited?.media === undefined) {
    return c.json({ error: "invalid", detail: "media: this draft's picture can't be removed by editing; discard it instead" }, 400);
  }
  let v;
  let addedUploads: string[] = [];
  try {
    v = validatePayload(a.kind, b.payload);
    // An edit may remove or reorder an email draft's attachments, and ADD files the owner uploaded from this
    // device (`u_…`, the device-only POST /uploads). A staged copy (`da_…`) must be one this draft already
    // carries: a copy made for another draft, or staged by a proposer, cannot be pulled in here. Reaching
    // this line took the owner's device token and human origin (above), so only he adds a file this way.
    // The facts are bound again from Prism's copies below; an upload is copied into the store there.
    const had = new Set(draftAttachmentIds(a.payload));
    const named = ((v.payload.attachments as Array<{ id: string }> | undefined) ?? []).map((x) => x.id);
    addedUploads = named.filter((x) => isUploadId(x));
    if (named.some((x) => !isUploadId(x) && !had.has(x))) {
      return bad(c, "attachments: an edit can keep or remove this draft's attachments and add files uploaded from this device; it cannot name another draft's copy");
    }
    v = { kind: v.kind, payload: await withReplyContext(v.kind, v.payload) };
  } catch (e) {
    if (e instanceof ApprovalInputError) return bad(c, e.message);
    throw e;
  }
  const next = createApproval({ owner, threadId: a.threadId, kind: v.kind, payload: v.payload, summary: a.summary, ttlMs: omniConfig.approvalTtlMs(), revises: a.id });
  if (!closeApproval(a.id, "revised", o.via, o.device, null, next.id)) return c.json({ error: "already_decided" }, 409);
  // The copies he removed are deleted now (the ones the new draft still names are kept by it).
  releaseDraftAttachments(draftAttachmentIds(a.payload));
  // The uploads he added are in the store now: the upload itself is no longer needed (one that also
  // belongs to a message stays, with that message).
  for (const u of addedUploads) deleteUnsentUpload(u);
  relinkApproval(owner, a.id, next.id);
  omniAudit({ actor: owner, via: o.via, action: "approval.edit", approvalId: a.id, threadId: a.threadId, digest: next.digest, status: "ok" });
  publishNotice({ type: "approval", id: next.id, op: "pending", threadId: a.threadId ?? undefined });
  return c.json({ approval: approvalView(next), replaced: a.id }, 201);
});

/** The card follows the decision; a failure here must never undo or hide a decision that already happened. */
function cardBookkeeping(owner: string, approvalId: string, outcome: Parameters<typeof cardAfterDecision>[2]): void {
  try {
    cardAfterDecision(owner, approvalId, outcome);
  } catch (e) {
    console.error("omni: card bookkeeping failed", approvalId, e);
  }
}

async function decide(c: Context): Promise<Response> {
  const owner = omniConfig.ownerEmail();
  const id = c.req.param("id") ?? "";
  const o = humanOrigin(c);
  if (!o.human) {
    omniAudit({ actor: owner, via: o.via, action: "approval.decide", approvalId: id, status: "refused", error: "human_origin_required" });
    return c.json({ error: "human_origin_required", detail: "decide on the device (session or device token)" }, 403);
  }
  const key = idemKeyOf(c);
  if (!key) return bad(c, "Idempotency-Key header: 8–200 characters of [A-Za-z0-9._:-] (required)");
  const b = await jsonBody(c);
  if (!b) return bad(c, "a JSON object body is required");
  const decision = b.decision === "approve" ? "send" : b.decision === "reject" ? "cancel" : b.decision;
  if (decision !== "send" && decision !== "cancel" && decision !== "revise") return bad(c, "decision: send|cancel|revise");
  // One door (2026-10-15): approving a send needs the owner's DEVICE token (hashed at rest,
  // bound to the Omni app), not a browser session cookie an agent on the host could replay.
  // Cancelling or asking for a revision sends nothing and stays open to a session.
  // A sign-in request is decided only from a device either way (review M2): a session must
  // not be able to deny the owner's real sign-in, or approve a fake one.
  if ((decision === "send" || getApproval(owner, id)?.kind === "device-sign-in") && o.via !== "device") {
    omniAudit({ actor: owner, via: o.via, action: "approval.decide", approvalId: id, status: "refused", error: "device_required" });
    return c.json({ error: "device_required", detail: "approve sends in the Omni app on a signed-in device" }, 403);
  }
  const digest = typeof b.digest === "string" ? b.digest : b.payloadHash;
  if (typeof digest !== "string" || !DIGEST_RE.test(digest)) return bad(c, "digest: the 64-hex digest of the draft shown");
  expireApprovals();
  const a = getApproval(owner, id);
  if (!a) return c.json({ error: "not_found" }, 404);
  // Replay: the same key on an already-decided approval answers the stored outcome.
  if (a.status !== "pending") {
    if (rawIdemKey(owner, id) === key) {
      c.header("Idempotent-Replayed", "true");
      return c.json({ approval: approvalView(a) });
    }
    if (a.status === "expired") {
      omniAudit({ actor: owner, via: o.via, action: "approval.decide", approvalId: id, threadId: a.threadId, digest, status: "refused", error: "expired" });
      return c.json({ error: "expired" }, 410);
    }
    return c.json({ error: a.status === "approved" ? "in_progress" : "already_decided", status: a.status }, 409);
  }
  if (digest !== a.digest) {
    omniAudit({ actor: owner, via: o.via, action: "approval.decide", approvalId: id, threadId: a.threadId, digest, status: "refused", error: "digest_mismatch" });
    return c.json({ error: "digest_mismatch", detail: "the draft changed since it was shown — review it again" }, 409);
  }
  // Decided on the watch: only what the owner's watch settings allow, checked at this moment.
  const watch = watchTokens(c);
  const watchNo = watch && watchRefusal(watch, a.kind, isCommsDraft(a));
  if (watchNo) {
    omniAudit({ actor: owner, via: o.via, action: `approval.${decision}`, approvalId: id, threadId: a.threadId, digest, status: "refused", error: watchNo.error });
    return c.json(watchNo, 409);
  }
  if (decision === "cancel" || decision === "revise") {
    if (!closeApproval(id, decision === "cancel" ? "cancelled" : "revised", o.via, o.device, key)) return c.json({ error: "already_decided" }, 409);
    // A discarded draft's files are deleted now; one sent back for revision keeps them for the new draft.
    if (decision === "cancel") releaseDraftAttachments(draftAttachmentIds(a.payload));
    omniAudit({ actor: owner, via: o.via, action: `approval.${decision}`, approvalId: id, threadId: a.threadId, digest, status: "ok" });
    publishNotice({ type: "approval", id, op: decision === "cancel" ? "cancelled" : "revised", threadId: a.threadId ?? undefined });
    let turnId: string | null = null;
    let revising = false;
    const feedback = typeof b.feedback === "string" ? b.feedback.trim().slice(0, 20_000) : "";
    // A denied tool call: the thread shows it (the turn that asked is still running).
    if (a.kind === "command" && a.threadId && getThread(a.threadId)) emit(a.threadId, null, { t: "approval", approval: approvalView(getApproval(owner, id)!) });
    // A Comms draft is refined in ITS conversation's Omni thread (card-thread egress rules, review N7),
    // whatever thread proposed it.
    const reviseThread = isCommsDraft(a) ? omniThreadFor(String(a.payload.commsThreadId)) : a.threadId;
    if (decision === "revise" && a.kind !== "command" && reviseThread && getThread(reviseThread) && feedback) {
      // The feedback goes back into the thread as a turn; Hermes proposes a new draft.
      const r = startTurn(reviseThread, `Revise the ${a.kind} draft (approval ${a.id}) as follows. Propose the new draft with omni_propose; do not send anything.\n\n${feedback}`, `revise-${key}`.slice(0, 200));
      turnId = "turn" in r ? r.turn.id : "active" in r ? r.active.id : r.replay.id;
      // Only a turn that is running moves the card to working; a replayed (already ended) one would strand it there.
      revising = "turn" in r || "active" in r;
    }
    if (a.kind !== "command") cardBookkeeping(owner, id, revising ? "revised" : "cancelled");
    return c.json({ approval: approvalView(getApproval(owner, id)!), turnId });
  }
  // A Comms draft is approved where the owner provably had the whole of it in front of him (round 3,
  // ruling 5). In Comms that is the review sheet. In the Omni app (owner request 2026-12-07) it is the
  // draft card of a build that says it shows the card's conversation block (who, which service, the
  // last messages) above the full text, and asks for device-owner presence like every Omni send; an
  // older Omni build, or any other client, still shows "Review in Comms". The watch (`watch`: allowed by
  // the owner's watch settings, just above) shows the same block and text, and offers Approve only after
  // the end was on screen. A picture draft stays Comms-only: only Comms shows the picture before Approve.
  if (isCommsDraft(a) && requestClientId(c) !== COMMS_CLIENT_ID
    && !((watch || (requestClientId(c) === OMNI_CLIENT_ID && omniShowsCommsDrafts(c))) && !draftMediaOf(a.payload))) {
    omniAudit({ actor: owner, via: o.via, action: "approval.send", approvalId: id, threadId: a.threadId, digest, status: "refused", error: "approve_in_comms" });
    return c.json({ error: "approve_in_comms", detail: "Review and approve this reply in Comms." }, 409);
  }
  // A NEW conversation is approved only where the exact address is read first: an Omni build that
  // shows the name Prism knows, the address in full and what the service will do. And never once a
  // conversation with that address exists (the draft then belongs in it). Both refuse before any claim.
  if (isNewConversationDraft(a)) {
    const refuseNew = (error: string, detail: string) => {
      omniAudit({ actor: owner, via: o.via, action: "approval.send", approvalId: id, threadId: a.threadId, digest, status: "refused", error });
      return c.json({ error, detail }, 409);
    };
    if (requestClientId(c) !== OMNI_CLIENT_ID || !omniShowsNewConversations(c)) return refuseNew("update_app", "Update the Omni app to review this new conversation.");
    const n = newConversationOf(a.payload);
    const h = n ? parseHandle(n.handle) : null;
    if (!n || !h || h.value !== n.handle) return refuseNew("draft_refused", "This draft can't be sent: its address is not valid. Discard it.");
    if (existingChatFor(h, n.network)) return refuseNew("target_changed", "A conversation with this address exists now. Discard this draft; Omni can draft into that conversation.");
    const problem = draftBodyProblem(a.payload.body);
    if (problem) return refuseNew("draft_refused", `This draft can't be sent: ${problem}. Discard it.`);
  }
  // A picture draft needs a Comms build that can show the picture before Approve (the read gate), and
  // the file must still be the one the owner approved. Both refuse before anything is claimed.
  const media = isCommsDraft(a) ? draftMediaOf(a.payload) : null;
  if (media) {
    if (!clientShowsMedia(c)) {
      omniAudit({ actor: owner, via: o.via, action: "approval.send", approvalId: id, threadId: a.threadId, digest, status: "refused", error: "update_app" });
      return c.json({ error: "update_app", detail: "Update Comms to review this picture." }, 409);
    }
    try {
      await readDraftMediaBytes(media);
    } catch {
      omniAudit({ actor: owner, via: o.via, action: "approval.send", approvalId: id, threadId: a.threadId, digest, status: "refused", error: "target_changed" });
      return c.json({ error: "target_changed", detail: "The picture or video changed or is gone. Discard this draft." }, 409);
    }
  }
  // A Comms draft is checked again NOW (length + character policy, review N3): a draft that slipped
  // past the propose-time check (older code, a new path) is refused before anything is claimed.
  if (isCommsDraft(a)) {
    // With a picture the caption is optional (absent or empty = no caption); any caption is checked.
    const noCaption = !!media && (a.payload.body === undefined || a.payload.body === "");
    const problem = noCaption ? null : draftBodyProblem(a.payload.body);
    if (problem) {
      omniAudit({ actor: owner, via: o.via, action: "approval.send", approvalId: id, threadId: a.threadId, digest, status: "refused", error: "draft_refused" });
      return c.json({ error: "draft_refused", detail: `This draft can't be sent: ${problem}. Discard it.` }, 409);
    }
  }
  // An email draft with files: the app must be a build that shows each file before Approve, and every copy
  // must still be the bytes this draft's digest names. Both refuse before anything is claimed.
  if ((a.kind === "email" || a.kind === "email-reply") && a.payload.attachments !== undefined) {
    const files = draftAttachmentsOf(a.payload);
    const refuse = (error: string, detail: string): Response => {
      omniAudit({ actor: owner, via: o.via, action: "approval.send", approvalId: id, threadId: a.threadId, digest, status: "refused", error });
      return c.json({ error, detail }, 409);
    };
    if (!clientShowsEmailAttachments(c)) return refuse("update_app", "Update the Omni app to review this draft's attachments.");
    if (files === null) return refuse("target_changed", "This draft's attachments can't be verified. Discard it and ask for a new draft.");
    try {
      for (const f of files) await readDraftAttachment(f);
    } catch {
      return refuse("target_changed", "An attachment changed or is gone since this draft was made. Discard it and ask for a new draft.");
    }
  }
  // send: pre-check the executor so a disabled one costs nothing and keeps the approval pending.
  const exec = executorFor(a.kind, a.payload);
  if (!exec.available || !exec.enabled) {
    const error = exec.available ? "executor_disabled" : "executor_unavailable";
    omniAudit({ actor: owner, via: o.via, action: "approval.send", approvalId: id, threadId: a.threadId, digest, status: "refused", error });
    return c.json({ error, executor: exec.name, detail: exec.available ? "this kind of action is switched off on the server (ACTIONS_*_ENABLED)" : "no executor is wired for this kind yet" }, 503);
  }
  // A reply goes only to people already on the email it answers (proton_send.py sends to the draft's list as
  // written). Anyone else: refused before anything is claimed; the draft stays pending to edit or cancel.
  const recipients = await replyRecipientsCheck(a, owner);
  if (!recipients.ok) {
    omniAudit({ actor: owner, via: o.via, action: "approval.send", approvalId: id, threadId: a.threadId, digest, status: "refused", error: "target_changed" });
    return c.json({ error: "target_changed", detail: recipients.detail }, 409);
  }
  if (!claimApproval(id, digest, o.via, o.device, key)) return c.json({ error: "already_decided" }, 409);
  omniAudit({ actor: owner, via: o.via, action: "approval.approve", approvalId: id, threadId: a.threadId, digest, status: "ok" });
  if (a.kind === "device-sign-in") {
    // Nothing is sent: the parked sign-in request (routes/device.ts) sees `sent` on its next
    // poll and finishes the code exchange for exactly the client and redirect shown.
    finishApproval(id, "sent", { executor: "device-sign-in" });
    const doneA = getApproval(owner, id)!;
    publishNotice({ type: "approval", id, op: "sent" });
    return c.json({ approval: approvalView(doneA) });
  }
  if (a.kind === "command") {
    // Nothing is executed here. The approval is now `approved`; the plugin that paused the
    // call sees it on its next poll, lets that exact call run, and reports how it ended.
    const approved = getApproval(owner, id)!;
    publishNotice({ type: "approval", id, op: "approved", threadId: a.threadId ?? undefined });
    if (a.threadId && getThread(a.threadId)) emit(a.threadId, null, { t: "approval", approval: approvalView(approved) });
    return c.json({ approval: approvalView(approved) });
  }
  if (a.kind === "action") {
    // Nothing is executed here either: a new turn in the thread does the approved steps, under the
    // guard, with the permissions the action named (action-approvals.ts). It may queue behind a running turn.
    const run = runApprovedAction(owner, id);
    const approved = getApproval(owner, id)!;
    publishNotice({ type: "approval", id, op: approved.status === "approved" ? "approved" : approved.status, threadId: a.threadId ?? undefined });
    if (a.threadId && getThread(a.threadId)) emit(a.threadId, null, { t: "approval", approval: approvalView(approved) });
    return c.json({ approval: approvalView(approved), turnId: run.turnId, queued: run.queued });
  }
  let out: ExecOutcome;
  try {
    out = await executor({ kind: a.kind, payload: a.payload, approvalId: id, headers: forwardHeaders(c) });
  } catch {
    out = { status: "unknown", detail: { error: "executor_error" } };
  }
  if (out.status === "disabled") {
    unclaimApproval(id);
    omniAudit({ actor: owner, via: o.via, action: "approval.send", approvalId: id, threadId: a.threadId, digest, status: "refused", error: String(out.detail.error ?? "executor_disabled") });
    return c.json({ error: out.detail.error ?? "executor_disabled", executor: exec.name }, 503);
  }
  finishApproval(id, out.status, out.detail);
  // Sent: its files are deleted. Failed or unknown: they stay (draft-attachments.ts) so a retry sends the same bytes.
  if (out.status === "sent") releaseDraftAttachments(draftAttachmentIds(a.payload));
  omniAudit({ actor: owner, via: o.via, action: "approval.send", approvalId: id, threadId: a.threadId, digest, status: out.status, error: out.status === "sent" ? null : String(out.detail.error ?? "") || null });
  const done = getApproval(owner, id)!;
  publishNotice({ type: "approval", id, op: out.status, threadId: a.threadId ?? undefined });
  if (a.threadId && getThread(a.threadId)) {
    emit(a.threadId, null, { t: "approval", approval: approvalView(done) });
  }
  // An email Omni sent shows in its Comms conversation too (the vault syncs INBOX only).
  if (out.status === "sent") await echoOmniSentEmail(done, out.detail);
  // After the audit row and the notice: a real send always gets both, whatever the card does.
  cardBookkeeping(owner, id, out.status);
  return c.json({ approval: approvalView(done) }, out.status === "sent" ? 200 : out.status === "failed" ? 422 : 502);
}
omniApi.post("/approvals/:id/decision", decide);
omniApi.post("/approvals/:id/decide", decide);

/** Does this app build say it shows an email draft's files before Approve? `X-Omni-Features` lists tokens, comma-separated. */
function clientShowsEmailAttachments(c: Context): boolean {
  return (c.req.header("x-omni-features") ?? "").split(",").some((t) => t.trim().toLowerCase() === "email-attachments");
}

/**
 * One file of an email draft, for the owner to open before he approves: Prism's own copy, the bytes that
 * would be sent. Only an attachment the approval's payload names is served, and only while it still hashes
 * to the sha256 in that payload (the digest he approves covers it). 404 unknown / not this draft's / deleted
 * (the draft was sent or discarded); 409 `target_changed` when the copy is not the approved bytes any more.
 */
omniApi.get("/approvals/:id/attachments/:attachmentId", async (c) => {
  const a = getApproval(omniConfig.ownerEmail(), c.req.param("id") ?? "");
  const attId = c.req.param("attachmentId") ?? "";
  const fact = a && isDraftAttachmentId(attId) ? (draftAttachmentsOf(a.payload) ?? []).find((f) => f.id === attId) : undefined;
  if (!fact) return c.json({ error: "not_found" }, 404);
  let bytes: Buffer;
  try {
    bytes = await readDraftAttachment(fact);
  } catch {
    const live = a!.status === "pending" || a!.status === "approved";
    return live ? c.json({ error: "target_changed", detail: "This attachment changed or is gone. Discard the draft." }, 409) : c.json({ error: "not_found", detail: "This draft's files were deleted when it was decided." }, 404);
  }
  return new Response(new Uint8Array(bytes), {
    headers: {
      "Content-Type": fact.mime,
      "Content-Length": String(bytes.length),
      "Cache-Control": "private, no-store",
      "X-Content-Type-Options": "nosniff",
      "Content-Security-Policy": "default-src 'none'; sandbox",
      "Content-Disposition": contentDisposition(fact.name),
      "X-Attachment-Sha256": fact.sha256,
    },
  });
});

/**
 * A send script, launched by an executor above, proves it was: it presents the one-time
 * grant it was handed and the digest of exactly what it is about to send. The grant is
 * consumed whatever the verdict. 200 = go ahead (once); anything else = do not send.
 */
omniApi.post("/approvals/:id/send-grant/verify", async (c) => {
  // Unauthenticated (the grant is the credential), so bounded: a flood is refused, and
  // only presentations of a REAL grant are audited (an unknown token proves nothing and
  // must not be able to fill the audit table).
  const id = c.req.param("id") ?? "";
  // Per approval (a flood against one id cannot starve another approval's real send),
  // plus a generous global ceiling.
  const retry = consumeRateLimit(`omni-send-grant-verify:${id.slice(0, 100)}`, 20, 60_000) ?? consumeRateLimit("omni-send-grant-verify", 600, 60_000);
  if (retry !== null) {
    c.header("Retry-After", String(retry));
    return c.json({ ok: false, error: "rate_limited" }, 429);
  }
  const b = await jsonBody(c);
  if (!b) return bad(c, "a JSON object body is required");
  const owner = omniConfig.ownerEmail();
  const v = consumeSendGrant(id, b.token, b.digest, (aid) => getApproval(owner, aid)?.status ?? null);
  if (v.ok || v.error !== "invalid_grant")
    omniAudit({ actor: "send-script", via: "send-grant", action: "approval.grant", approvalId: id, digest: typeof b.digest === "string" ? b.digest : null, status: v.ok ? "ok" : "refused", error: v.ok ? null : v.error });
  return v.ok ? c.json({ ok: true, approvalId: id }) : c.json({ ok: false, error: v.error }, 403);
});

// ── jobs (Hermes cron) ──────────────────────────────────────────────────────

function rawJobRunner(j: Record<string, unknown>): boolean {
  return j.no_agent === true || !!j.script || !!j.monitor_script || !!j.monitor;
}
function guardedJob(j: Record<string, unknown>): boolean {
  const origin = j.origin as Record<string, unknown> | undefined;
  if (rawJobRunner(j) || j.deliver !== "local" || origin?.platform !== "api_server" || typeof origin.chat_id !== "string" || !/^omni_[a-f0-9]+$/.test(origin.chat_id)) return false;
  const thread = getThread(origin.chat_id);
  return !!thread && !thread.archived;
}
async function jobView(j: Record<string, unknown>): Promise<Record<string, unknown>> {
  const reviewedScript = await reviewedNudgeJob(j);
  const manageable = reviewedScript || guardedJob(j);
  const keep = ["id", "name", "schedule", "enabled", "paused", "next_run_at", "last_run_at", "last_status", "last_error", "deliver", "skill", "skills", "repeat", "state", "prompt", "origin", "no_agent", "script", "monitor_script", "monitor", "executed", "execution_mode"];
  return { reviewedScript, canEdit: manageable, canRun: manageable, canResume: manageable, ...Object.fromEntries(keep.filter((k) => j[k] !== undefined).map((k) => [k, k === "last_error" && typeof j[k] === "string" ? (j[k] as string).slice(0, 300) : j[k]])) };
}
omniApi.get("/jobs", async (c) => {
  try {
    return c.json({ jobs: await Promise.all((await hermes.listJobs(true)).map((j) => jobView(j as Record<string, unknown>))) });
  } catch (e) {
    return hermesFailure(c, e);
  }
});
omniApi.post("/jobs", async (c) => {
  const b = await jsonBody(c);
  if (!b) return bad(c, "a JSON object body is required");
  const name = typeof b.name === "string" ? b.name.trim() : "";
  const schedule = typeof b.schedule === "string" ? b.schedule.trim() : "";
  const prompt = typeof b.prompt === "string" ? b.prompt : "";
  const skill = typeof b.skill === "string" && b.skill.trim() ? b.skill.trim() : undefined;
  if (!name || name.length > 200) return bad(c, "name: 1–200 characters");
  if (!schedule || schedule.length > 200) return bad(c, "schedule: required");
  if (!prompt && !skill) return bad(c, "prompt or skill: required");
  if (skill && (skill.length > 200 || skill.startsWith("/") || skill.split("/").includes(".."))) return bad(c, "invalid skill name");
  if (prompt.length > 5000) return bad(c, "prompt: ≤5000 characters");
  if (b.deliver !== undefined && b.deliver !== "local") return bad(c, "new jobs deliver locally; outward actions require approval");
  const idem = idemKeyOf(c);
  if (!idem) return bad(c, "a valid Idempotency-Key is required");
  const body: Record<string, unknown> = { name, schedule, deliver: "local", ...(prompt ? { prompt } : {}), ...(skill ? { skills: [skill] } : {}) };
  const owner = omniConfig.ownerEmail();
  const reservation = reserveJobCreation(owner, idem, sha256(JSON.stringify(body)), newId("omni"));
  if (!reservation.inserted) {
    if (reservation.digest !== sha256(JSON.stringify(body))) return c.json({ error: "idempotency_conflict" }, 409);
    if (reservation.response && reservation.status) return c.json(JSON.parse(reservation.response), reservation.status as 201);
    return c.json({ error: "job_creation_outcome_unknown", mayHaveCreated: true, threadId: reservation.thread_id, message: "Refresh Recurring before creating another job." }, 409);
  }
  const threadId = reservation.thread_id;
  try {
    await hermes.createSession({ id: threadId, title: name });
    ensureThread({ id: threadId, title: name, source: "job", state: "scheduled" });
    publishNotice({ type: "thread", id: threadId, op: "created" });
    const job = await hermes.createJob(body, threadId);
    const origin = job.origin as Record<string, unknown> | undefined;
    if (origin?.platform !== "api_server" || origin.chat_id !== threadId || job.deliver !== "local") {
      let paused = false;
      try { await hermes.jobAction(job.id, "pause"); paused = true; } catch { /* outcome is explicitly reported */ }
      const response = { error: "job_approval_routing_unavailable", created: true, paused, threadId, job: await jobView(job), message: "The job was created. Do not create it again; verify its approval routing." };
      finishJobCreation(owner, idem, 503, response);
      return c.json(response, 503);
    }
    const response = { job: await jobView(job), threadId };
    finishJobCreation(owner, idem, 201, response);
    omniAudit({ actor: owner, via: requestVia(c), action: "job.create", threadId, status: "ok" });
    return c.json(response, 201);
  } catch (e) {
    if (e instanceof HermesError && e.code === "hermes_rejected") {
      const response = { error: "hermes_rejected", created: false, threadId };
      finishJobCreation(owner, idem, 400, response);
      return c.json(response, 400);
    }
    // Keep both the reservation and owner thread: a transport failure can follow a
    // successful creation, and that job must retain its approval destination.
    return c.json({ error: "job_creation_outcome_unknown", mayHaveCreated: true, threadId, message: "Refresh Recurring before creating another job." }, 502);
  }
});
omniApi.put("/jobs/:id", async (c) => {
  const id = c.req.param("id") ?? "";
  if (!JOB_ID_RE.test(id)) return c.json({ error: "not_found" }, 404);
  const b = await jsonBody(c);
  if (!b) return bad(c, "a JSON object body is required");
  if (Object.keys(b).some(k => !["name", "schedule", "prompt"].includes(k))) return bad(c, "only name, schedule and prompt can be edited");
  const patch: Record<string, unknown> = {};
  for (const k of ["name", "schedule", "prompt"]) {
    if (b[k] === undefined) continue;
    if (typeof b[k] !== "string" || (b[k] as string).length > (k === "prompt" ? 5000 : 200)) return bad(c, `invalid ${k}`);
    const value = k === "prompt" ? b[k] as string : (b[k] as string).trim();
    if (k !== "prompt" && !value) return bad(c, `${k}: required`);
    patch[k] = value;
  }
  if (!Object.keys(patch).length) return bad(c, "an edit is required");
  try {
    const existing = await hermes.getJob(id);
    const reviewed = await reviewedNudgeJob(existing);
    if (rawJobRunner(existing) && !reviewed) return c.json({ error: "script_job_read_only" }, 403);
    if (reviewed && b.prompt !== undefined) return c.json({ error: "script_job_read_only" }, 403);
    if (!guardedJob(existing) && !reviewed) return c.json({ error: "job_approval_routing_required" }, 409);
    if (patch.prompt === "" && !existing.skill && !(Array.isArray(existing.skills) && existing.skills.length)) return bad(c, "prompt or skill: required");
    const job = await hermes.updateJob(id, patch);
    return c.json({ job: await jobView(job) });
  } catch (e) { return hermesFailure(c, e); }
});
omniApi.delete("/jobs/:id", async (c) => {
  const id = c.req.param("id") ?? "";
  if (!JOB_ID_RE.test(id)) return c.json({ error: "not_found" }, 404);
  try { await hermes.deleteJob(id); return c.json({ ok: true }); }
  catch (e) { return hermesFailure(c, e); }
});
omniApi.post("/jobs/:id/:action", async (c) => {
  const id = c.req.param("id") ?? "";
  const action = c.req.param("action");
  if (!JOB_ID_RE.test(id)) return c.json({ error: "not_found" }, 404);
  if (action !== "pause" && action !== "resume" && action !== "run") return c.json({ error: "not_found" }, 404);
  try {
    if (action === "run" || action === "resume") {
      const stored = await hermes.getJob(id);
      const reviewed = await reviewedNudgeJob(stored);
      if (action === "run" && rawJobRunner(stored) && !reviewed) return c.json({ error: "script_job_run_unavailable" }, 403);
      if (!guardedJob(stored) && !reviewed) {
        return c.json({ error: "job_approval_routing_required", message: "This job needs local delivery and an accessible owner conversation before it can run." }, 409);
      }
    }
    const job = await hermes.jobAction(id, action);
    omniAudit({ actor: omniConfig.ownerEmail(), via: requestVia(c), action: `job.${action}`, status: "ok" });
    return c.json({ job: await jobView(job as Record<string, unknown>) });
  } catch (e) {
    return hermesFailure(c, e);
  }
});

// Existing skills only; all routes inherit owner authentication and capped JSON.
function skillFailure(c: Context, error: unknown) {
  if (error instanceof SkillError) return c.json({ error: error.code }, error.status as 400);
  return c.json({ error: "skills_unavailable" }, 503);
}
omniApi.get("/skills", async c => {
  try { return c.json({ skills: await listSkills() }); } catch(e) { return skillFailure(c,e); }
});
omniApi.get("/skills/:id", async c => {
  try { return c.json({ skill: await readSkill(c.req.param("id")) }); } catch(e) { return skillFailure(c,e); }
});
omniApi.put("/skills/:id", async c => {
  const body = await jsonBody(c);
  if (!body || typeof body.text !== "string" || typeof body.revision !== "string" || Object.keys(body).some(k => !["text", "revision"].includes(k))) return bad(c,"text and revision are required");
  if (Buffer.byteLength(body.text) > SKILL_CAP) return c.json({error:"skill_too_large"},413);
  try {
    const skill = await saveSkill(c.req.param("id"),body.text,body.revision);
    omniAudit({ actor: omniConfig.ownerEmail(), via: requestVia(c), action: "skill.save", digest: skill.revision, status: "ok" });
    return c.json({skill});
  } catch(e) { return skillFailure(c,e); }
});

// ── today ───────────────────────────────────────────────────────────────────

omniApi.get("/today", async (c) => {
  const q = c.req.query("date");
  if (q !== undefined && !validDate(q)) return bad(c, "date: YYYY-MM-DD");
  return c.json(await buildToday(dispatcherFor(c), q ?? localDate()));
});

// Uses the same owner authentication and vault credential as Today; cursors are data.
omniApi.get("/tasks", async (c) => {
  c.header("Cache-Control", "private, no-store");
  const cursor = c.req.query("cursor");
  if (cursor !== undefined && (!cursor || cursor.length > 512 || !/^[A-Za-z0-9+/]+$/.test(cursor))) return bad(c, "cursor: an opaque task page cursor");
  try { return c.json(await buildTasksPage(dispatcherFor(c), cursor)); }
  catch (e) {
    if (e instanceof Error && ["bad_request", "invalid_query", "query_400"].includes(e.message)) return bad(c, "cursor: invalid or no longer belongs to this task query");
    return c.json({ error: "tasks_unavailable" }, 502);
  }
});

// ── hooks (Hermes omni-bridge plugin, sweeps): loopback + service token ────

/**
 * A file for an email draft, handed over by the proposer BEFORE it proposes (the omni-bridge plugin, or
 * scripts/omni_propose.py, read it under the agent repo's path rules). The raw bytes are the body; `?name=` is
 * the file name. Prism keeps its own copy (draft-attachments.ts), reads the type from the content and answers
 * `201 {id, name, mime, size, sha256}`; the draft then names the copy by `id`. Nothing is proposed or sent.
 * 400 empty; 413 over 18 MB; 415 not an attachable type; 429 the store is full. Loopback + service token.
 */
omniApi.post(
  "/hooks/draft-attachments",
  bodyLimit({ maxSize: DRAFT_MAX_BYTES, onError: (c) => c.json({ error: "too_large", detail: `the attachments of one email can be at most ${DRAFT_MAX_BYTES / 1_000_000} MB together` }, 413) }),
  async (c) => {
    const retry = consumeRateLimit("omni-draft-attachment", 60, 60_000);
    if (retry !== null) {
      c.header("Retry-After", String(retry));
      return c.json({ error: "rate_limited", retryAfter: retry }, 429);
    }
    try {
      const fact = await stageDraftAttachment(Buffer.from(await c.req.arrayBuffer()), c.req.query("name") ?? "");
      omniAudit({ actor: "hermes", via: "service-token", action: "attachment.stage", digest: fact.sha256, status: "ok" });
      return c.json(fact, 201);
    } catch (e) {
      if (e instanceof DraftAttachmentError) return c.json({ error: e.code, detail: e.message }, e.status);
      console.error(`[omni] draft attachment: ${(e as Error)?.message}`);
      return c.json({ error: "internal_error" }, 500);
    }
  },
);

/** `omni_propose`: a draft for Benjamin's review. Stores it; sends NOTHING. */
omniApi.post("/hooks/propose", async (c) => {
  const owner = omniConfig.ownerEmail();
  const b = await jsonBody(c);
  if (!b) return bad(c, "a JSON object body is required");
  let threadId: string | null = null;
  if (b.threadId !== undefined && b.threadId !== null) {
    if (typeof b.threadId !== "string" || !SESSION_ID_RE.test(b.threadId)) return bad(c, "threadId: a thread (Hermes session) id");
    threadId = b.threadId;
  }
  if (typeof b.kind === "string" && SERVER_ONLY_KINDS.includes(b.kind)) return bad(c, `kind: ${b.kind} is created by Prism itself`);
  let v;
  try {
    v = validatePayload(b.kind, b.payload);
    v = { kind: v.kind, payload: await withReplyContext(v.kind, v.payload) };
  } catch (e) {
    if (e instanceof ApprovalInputError) return bad(c, e.message);
    throw e;
  }
  const ttl = typeof b.expiresInSec === "number" && b.expiresInSec >= 60 && b.expiresInSec <= 7 * 86_400 ? b.expiresInSec * 1000 : omniConfig.approvalTtlMs();
  // The agent replaces its own earlier draft(s): checked before anything is stored, withdrawn right
  // after the replacement exists (no await in between; omni/supersede.ts has the rules).
  let supersede: SupersedePlan | null;
  try {
    expireApprovals();
    supersede = planSupersede(owner, threadId, b.supersedes, b.supersedesReason);
  } catch (e) {
    if (e instanceof ApprovalInputError) return bad(c, e.message);
    throw e;
  }
  const a = proposeApproval({ owner, threadId, kind: v.kind, payload: v.payload, summary: typeof b.summary === "string" ? b.summary : null, ttlMs: ttl, actor: "hermes", via: "service-token", push: false });
  const withdrew = supersede ? applySupersede(owner, supersede, a) : [];
  // A draft for a card is announced as that card ("Draft ready to send"), unless he asked for it (cardAfterProposal
  // then pushes it as an approval itself); any other draft as itself.
  // A message draft's push names its room ("Message to Sam on WhatsApp is ready").
  if (a.kind === "message") await warmRoomLabels();
  const carded = a.kind === "command" ? null : cardAfterProposal(owner, threadId, a.id);
  if (!carded) {
    // A draft with no chat gets its own, so the tap always lands on the draft and its buttons.
    let chat: string | null = null;
    if (!threadId && a.kind !== "command") {
      try {
        chat = await openLoneApprovalChat(owner, a);
      } catch {
        console.error("[omni] lone approval chat unavailable; announcing the approval itself");
      }
    }
    if (chat) pushOmni("OMNI_THREAD", chat, approvalBody(a) || undefined);
    else if (a.kind === "command") pushOmni("OMNI_APPROVAL", a.id);
    else announceDraft(threadId, a.id, () => pushOmni("OMNI_APPROVAL", a.id));
  }
  if (a.kind !== "command") void warmOriginalRecipients(owner, [a]).catch(() => undefined);
  // An email draft's files as Prism bound them (the proposer can name the same copies again on a retry).
  const files = a.kind === "email" || a.kind === "email-reply" ? draftAttachmentsOf(a.payload) : null;
  // A Comms draft (an iMessage/SMS chat always is one) is approved in Comms: the proposer is told
  // where, and which conversation and service the draft was bound to, so it can say so.
  const channel = a.kind === "message" ? newConversationChannel(a.payload) ?? commsDraftChannel(a.payload) : null;
  return c.json({ id: a.id, digest: a.digest, status: a.status, expiresAt: new Date(a.expiresAt).toISOString(), ...(files?.length ? { attachments: files } : {}), ...(channel ? { channel } : {}),
    // What `supersedes` did: the drafts withdrawn, and those that were already closed or decided meanwhile.
    ...(supersede ? { withdrew, notWithdrawn: [...supersede.skipped, ...supersede.withdraw.filter((x) => !withdrew.includes(x.id)).map((x) => ({ id: x.id, status: getApproval(owner, x.id)?.status ?? "unknown" }))] } : {}) }, 201);
});

/**
 * Has the person decided? For the plugin holding a paused tool call, and for a caller that proposed a
 * draft and follows it (e.g. releases calendar holds when it is rejected or expires). Only the status —
 * never the payload (the caller has it) and nothing that would let it decide for them. Any kind.
 */
omniApi.get("/hooks/approvals/:id", (c) => {
  expireApprovals();
  const a = getApproval(omniConfig.ownerEmail(), c.req.param("id") ?? "");
  if (!a) return c.json({ error: "not_found" }, 404);
  // An edited draft is a new approval; the caller follows the chain to the version he decides on.
  if (a.status === "revised") return c.json({ id: a.id, status: a.status, digest: a.digest, decidedVia: a.decidedVia, supersededBy: a.supersededBy });
  return c.json({ id: a.id, status: a.status, digest: a.digest, decidedVia: a.decidedVia });
});

/**
 * The guard, before it would pause a call: did the owner approve an `action` whose turn is running in
 * this thread, and which approval-tier rules did it name? Only that — never a payload, never a decision.
 */
omniApi.get("/hooks/threads/:threadId/action-grants", (c) => {
  const threadId = c.req.param("threadId") ?? "";
  if (!SESSION_ID_RE.test(threadId)) return bad(c, "threadId: a thread (Hermes session) id");
  expireApprovals();
  return c.json({ threadId, actions: actionGrants(threadId) });
});

/** The approved call ran: how it ended (`sent` = it ran, `failed` = it ran and failed). */
omniApi.post("/hooks/approvals/:id/result", async (c) => {
  const b = await jsonBody(c);
  if (!b || typeof b.ok !== "boolean") return bad(c, "{ok: boolean} is required");
  const owner = omniConfig.ownerEmail();
  const a = getApproval(owner, c.req.param("id") ?? "");
  if (!a || a.kind !== "command") return c.json({ error: "not_found" }, 404);
  if (a.status !== "approved") return c.json({ error: "conflict", status: a.status }, 409);
  finishApproval(a.id, b.ok ? "sent" : "failed", { executor: "hermes-turn", ran: true, ok: b.ok });
  omniAudit({ actor: "hermes", via: "service-token", action: "approval.ran", approvalId: a.id, threadId: a.threadId, digest: a.digest, status: b.ok ? "sent" : "failed" });
  const done = getApproval(owner, a.id)!;
  publishNotice({ type: "approval", id: a.id, op: b.ok ? "sent" : "failed", threadId: a.threadId ?? undefined });
  if (a.threadId && getThread(a.threadId)) emit(a.threadId, null, { t: "approval", approval: approvalView(done) });
  return c.json({ id: a.id, status: done.status });
});

/** The plugin stopped waiting (nobody answered): the question is taken back. */
omniApi.post("/hooks/approvals/:id/withdraw", async (c) => {
  const owner = omniConfig.ownerEmail();
  const a = getApproval(owner, c.req.param("id") ?? "");
  if (!a || a.kind !== "command") return c.json({ error: "not_found" }, 404);
  if (a.status === "pending" && closeApproval(a.id, "cancelled", "withdrawn", null, null)) {
    omniAudit({ actor: "hermes", via: "service-token", action: "approval.withdraw", approvalId: a.id, threadId: a.threadId, digest: a.digest, status: "ok" });
    publishNotice({ type: "approval", id: a.id, op: "cancelled", threadId: a.threadId ?? undefined });
    if (a.threadId && getThread(a.threadId)) emit(a.threadId, null, { t: "approval", approval: approvalView(getApproval(owner, a.id)!) });
  }
  return c.json({ id: a.id, status: getApproval(owner, a.id)!.status });
});

/** Post-turn hook: Hermes finished a turn the app did not start (heartbeat, cron, /goal). */
omniApi.post("/hooks/turn", async (c) => {
  const b = await jsonBody(c);
  if (!b) return bad(c, "a JSON object body is required");
  const sessionId = b.sessionId;
  if (typeof sessionId !== "string" || !SESSION_ID_RE.test(sessionId)) return bad(c, "sessionId: a Hermes session id");
  // While the app's own turn runs on this thread there is no news to announce: the turn is
  // being streamed, and its end is announced by the turn runner. (A notice here would push
  // "new message" for a turn the person is watching.)
  if (activeTurn(sessionId)) return c.json({ ok: true, threadId: sessionId, ignored: "turn_running" }, 202);
  const t = getThread(sessionId) ?? ensureThread({ id: sessionId, source: "hermes" });
  bumpUnread(t.id);
  emit(t.id, null, { t: "status", state: t.state, reason: "agent_message" });
  publishNotice({ type: "thread", id: t.id, op: "message" });
  pushOmni("OMNI_THREAD", t.id);
  return c.json({ ok: true, threadId: t.id }, 202);
});


omniApi.post("/hooks/proactive/intake", async c => {
 const b=await jsonBody(c);if(!b)return bad(c,"JSON object required");
 return c.json(proactiveIntake());
});
omniApi.post("/hooks/proactive/intake/ack", async c => {
 const b=await jsonBody(c);if(!b)return bad(c,"JSON object required");
 try{return c.json({acknowledged:acknowledgeProactiveIntake(b.generation)});}
 catch{return bad(c,"valid generation required");}
});

omniApi.post("/hooks/proactive/source-health", async c => {
 const body=await jsonBody(c);if(!body)return bad(c,"JSON object required");
 return c.json(await proactiveSourceHealth());
});

omniApi.post("/hooks/proactive/suppressed", async c => {
 const b=await jsonBody(c);if(!b)return bad(c,"JSON object required");
 try{return c.json({suppressedSourceIds:suppressedProactiveSources(omniConfig.ownerEmail(),b.sourceIds)});}
 catch(e){if(e instanceof ProactiveError)return c.json({error:e.code},e.status);throw e;}
});

omniApi.post("/hooks/proactive/resolve", async c => {
 const b=await jsonBody(c);if(!b)return bad(c,"JSON object required");
 try{return c.json(await resolveProactiveSources(omniConfig.ownerEmail(),b.sources));}
 catch(e){if(e instanceof ProactiveError)return c.json({error:e.code},e.status);throw e;}
});

omniApi.post("/hooks/proactive/preferences", async c => {
 const b=await jsonBody(c);if(!b)return bad(c,"JSON object required");
 try{return c.json(syncAttentionPreferences(omniConfig.ownerEmail(),b.version,b.preferences));}
 catch(e){if(e instanceof AttentionPreferenceError)return c.json({error:e.code},e.status);throw e;}
});

omniApi.post("/hooks/proactive/owner-intent", async c => {
 const b=await jsonBody(c);if(!b||typeof b.threadId!=="string"||!SESSION_ID_RE.test(b.threadId)||typeof b.sessionId!=="string"||!SESSION_ID_RE.test(b.sessionId)||!b.change||typeof b.change!=="object"||Array.isArray(b.change))return bad(c,"owner turn scope required");
 const scope=proactiveOwnerScope(omniConfig.ownerEmail(),b.threadId,b.sessionId);
 return scope?c.json(scope):c.json({authorized:false,error:"current_owner_turn_required"},403);
});

omniApi.post("/hooks/proactive", async c => {
 const body=await jsonBody(c);if(!body)return bad(c,"JSON object required");
 try {const decision=parseProactiveDecision(body);const result=await publishProactive(omniConfig.ownerEmail(),decision);return c.json(result,result.replayed?200:201);}
 catch(e){if(e instanceof ProactiveError)return c.json({error:e.code},e.status);return hermesFailure(c,e);}
});

/** A daily routine's run → its own chat (routines.ts). Service token only, like every hook. */
omniApi.post("/hooks/routine", async (c) => {
  const b = await jsonBody(c);
  if (!b) return bad(c, "a JSON object body is required");
  try {
    const p = await parseRoutinePublish(b);
    const r = await publishRoutine(omniConfig.ownerEmail(), p);
    return c.json(r, r.replayed ? 200 : 201);
  } catch (e) {
    if (e instanceof RoutineError) return c.json({ error: e.code, ...(e.detail ? { detail: e.detail } : {}) }, e.status);
    return hermesFailure(c, e);
  }
});

/** General Omni status for the service-token holder: did card pushes go out (last 24h), and how many cards were created since the start of today (Omni zone)? */
omniApi.get("/hooks/health-summary", async (c) => {
  const owner = omniConfig.ownerEmail(), now = Date.now();
  const n = (db.prepare("SELECT COUNT(*) n FROM omni_item_cards WHERE owner_email = ? AND created_at >= ?").get(owner, startOfLocalDay(now)) as { n: number }).n;
  // `voice`: each engine checked now (its own cached check), plus which one powers the Omni voice.
  const setting = omniVoiceSetting(owner);
  return c.json({ pushes: pushSummary(owner, now), cards: { createdToday: n }, voice: { ...(await voiceEngineHealth(true)), omniVoice: { engineID: setting.engineID, voiceID: setting.voiceID, chosen: setting.chosen } } });
});

/** Is Omni answering right now? Batch jobs that share its local model wait while it is. A count, nothing else. */
omniApi.get("/hooks/busy", (c) => {
  c.header("Cache-Control", "private, no-store");
  return c.json({ running: runningThreadIds().length });
});

/** The Omni voice for integrations on this machine (meeting speech, Hermes' own text-to-speech): routes/omni-voice-hooks.ts. */
/**
 * What each AI may see, as the owner chose it, for the agent's own tools on this machine: they pick the vault
 * connection of each lookup by it (docs/model-access.md). `null` until something is saved. Read only.
 */
omniApi.get("/hooks/model-access", (c) => {
  const p = access.policy();
  c.header("Cache-Control", "private, no-store");
  return c.json(p && { watching: p.watching, rules: p.rules, other: p.other });
});

/**
 * Of these notes and conversations, the ones every one of these models may see. The agent's tools ask before
 * they show a search result (they enforce, not Prism). With `thread`, what may not be seen is remembered for
 * the turn that is running there, so the app can offer another model. Ids only, both ways.
 */
omniApi.post("/hooks/model-access/readable", async (c) => {
  const b = await jsonBody(c);
  const ids = (v: unknown): string[] | null => (v === undefined ? [] : Array.isArray(v) && v.length <= 100 && v.every((x) => typeof x === "string" && x.length > 0 && x.length <= 300) ? (v as string[]) : null);
  const notes = ids(b?.notes), chats = ids(b?.chats);
  const models = Array.isArray(b?.models) && b.models.length <= 20 ? b.models.map(parseChoice) : [];
  if (!b || !notes || !chats || !models.length || models.some((m) => !m)) return bad(c, "models: [{provider, model}]; notes, chats: up to 100 ids each");
  const r = await access.readable(models as NonNullable<(typeof models)[number]>[], notes, chats, privateRoute()?.choice ?? null);
  if (typeof b.thread === "string") noteLeftOut(b.thread, r.held);
  c.header("Cache-Control", "private, no-store");
  return c.json({ notes: r.notes, chats: r.chats, leftOut: r.held.length });
});

omniApi.route("/hooks/voice", omniVoiceHooks);

/** Semantic search for Omni (omni-bridge `omni_semantic_search`): routes/omni-search-hooks.ts. Read only. */
omniApi.route("/hooks/search", omniSearchHooks);

/** The understanding step's card for one item. Proposes nothing outward; see docs/omni-module.md § Item cards.
 *  Optional `dueAt` (epoch ms) is when the item is due; `urgency` in every card response is computed from it at read time. */
omniApi.post("/hooks/cards", async (c) => {
  const b = await jsonBody(c);
  if (!b) return bad(c, "a JSON object body is required");
  try {
    const r = await publishCard(omniConfig.ownerEmail(), parseCardPublish(b));
    return c.json({ card: cardView(r.card), created: r.created, changed: r.changed, droppedFacts: r.droppedFacts, ...(r.ignored ? { ignored: r.ignored } : {}), ...(r.flagged ? { flagged: r.flagged } : {}) }, r.created ? 201 : 200);
  } catch (e) {
    return cardFailure(c, e);
  }
});

/** omni-bridge: is this thread an item card's thread? Its turns get no web, browser or fetch tools. */
omniApi.get("/hooks/cards/thread/:threadId", (c) => {
  const threadId = c.req.param("threadId") ?? "";
  if (!SESSION_ID_RE.test(threadId)) return bad(c, "threadId: a thread (Hermes session) id");
  // An Omni-in-Comms thread (comms/omni.ts) is driven by other people's chat text, exactly like a card
  // thread: the agent's guard (omni-bridge card_egress) must apply the card-thread egress rules to it
  // (no signed-in browser, restricted fetch). Fail closed on either signal.
  const t = getThread(threadId);
  if (t?.source === "comms" || isCommsOmniThread(threadId)) return c.json({ carded: true, reason: "comms" });
  return c.json({ carded: cardsByThread(omniConfig.ownerEmail(), threadId).length > 0 });
});

/** A card's current state, for a caller that proposed something against it and must follow it (e.g. release a hold
 *  when the card is dismissed). `outcome` is the action of the card's latest outcome (`expired`, `dismiss`, ...) or null.
 *  `chosenOptionId` is the option he chose / approved on the card, or null. */
omniApi.get("/hooks/cards/:cardId", (c) => {
  const id = c.req.param("cardId") ?? "";
  if (!CARD_ID_RE.test(id)) return bad(c, "cardId: a card id");
  const card = getCard(omniConfig.ownerEmail(), id);
  if (!card) return c.json({ error: "not_found" }, 404);
  return c.json({ id: card.id, state: card.state, outcome: card.outcomes.at(-1)?.action ?? null, chosenOptionId: card.chosenOptionId ?? null, updatedAt: new Date(card.updatedAt).toISOString() });
});

/** omni_card: the card's own turn posts an updated card into Decide. */
omniApi.post("/hooks/cards/thread", async (c) => {
  const b = await jsonBody(c);
  if (!b || typeof b.threadId !== "string" || !SESSION_ID_RE.test(b.threadId)) return bad(c, "threadId: the card's thread (Hermes session) id");
  try {
    const r = await updateCardFromThread(omniConfig.ownerEmail(), b.threadId, b);
    return c.json({ card: cardView(r.card), droppedFacts: r.droppedFacts });
  } catch (e) {
    return cardFailure(c, e);
  }
});

/** omni_media: save a finished Media Studio file into the vault (omni/media-import.ts). Snake_case or camelCase body.
 *  201 with the result (a replay of the same job id answers 201 with the original); 400 validation; 413 too large;
 *  415 not an image/video; 502 the source or the vault could not be reached; 503 OMNI_MEDIA_ORIGINS unset. */
omniApi.post("/hooks/media", async (c) => {
  const b = await jsonBody(c);
  if (!b) return bad(c, "a JSON object body is required");
  const pick = (snake: string, camel: string): unknown => (b[snake] !== undefined ? b[snake] : b[camel]);
  try {
    const r = await importOmniMedia({
      sourceUrl: pick("source_url", "sourceUrl") as string,
      title: b.title as string,
      prompt: b.prompt as string | undefined,
      model: b.model as string | undefined,
      jobId: pick("job_id", "jobId") as string | undefined,
      threadId: pick("thread_id", "threadId") as string | undefined,
    });
    return c.json(r, 201);
  } catch (e) {
    if (e instanceof MediaImportError) return c.json({ error: e.code, detail: e.message }, e.status);
    console.error(`[omni] media import: ${(e as Error)?.message}`);
    return c.json({ error: "internal_error" }, 500);
  }
});

/** omni_save_edit: a video Omni edited itself, sent as the raw request body (omni/media-import.ts `importOmniEdit`).
 *  Query: `title` (required), `job_id`, `thread_id`, `notes`. 201 with the same result as /hooks/media; 400 validation;
 *  413 over 200 MiB or the vault quota; 415 not MP4/WebM/QuickTime; 502 the vault unreachable. Loopback + service token. */
omniApi.post(
  "/hooks/media/upload",
  bodyLimit({ maxSize: MEDIA_MAX_BYTES, onError: (c) => c.json({ error: "too_large", detail: `file is larger than ${MEDIA_MAX_BYTES / 1048576} MiB` }, 413) }),
  async (c) => {
    const q = (k: string): string | undefined => c.req.query(k) || undefined;
    try {
      const bytes = Buffer.from(await c.req.arrayBuffer());
      const r = await importOmniEdit({ bytes, title: q("title") as string, notes: q("notes"), jobId: q("job_id"), threadId: q("thread_id") });
      return c.json(r, 201);
    } catch (e) {
      if (e instanceof MediaImportError) return c.json({ error: e.code, detail: e.message }, e.status);
      console.error(`[omni] media upload: ${(e as Error)?.message}`);
      return c.json({ error: "internal_error" }, 500);
    }
  },
);

/** omni_media: send a vault picture to Media Studio's library (omni/media-import.ts). Body `{attachment_id}` (or
 *  `attachmentId`). 200 `{libraryPath, url}`; 400 validation; 404 unknown/deleted/trashed; 413 over 30 MB;
 *  415 not a PNG/JPEG/WebP; 502 Media Studio or the vault unreachable; 503 OMNI_MEDIA_ORIGINS unset. */
omniApi.post("/hooks/media/to-studio", async (c) => {
  const b = await jsonBody(c);
  if (!b) return bad(c, "a JSON object body is required");
  try {
    const r = await sendAttachmentToStudio((b.attachment_id !== undefined ? b.attachment_id : b.attachmentId) as string);
    return c.json(r);
  } catch (e) {
    if (e instanceof MediaImportError) return c.json({ error: e.code, detail: e.message }, e.status);
    console.error(`[omni] media to-studio: ${(e as Error)?.message}`);
    return c.json({ error: "internal_error" }, 500);
  }
});

/** omni_media: send a photo from the Comms conversation the turn is working on to Media Studio's library, folder
 *  "comms" (comms/photo-to-studio.ts). Body `{thread_id, message_id, index?}` (Omni thread id; camelCase also taken).
 *  200 `{libraryPath, url, sender, sentAt, preview?}` (preview: a data URL of the photo, downscaled to a JPEG if over 2 MiB,
 *  omitted if that fails); 400 shape; 404 unknown thread / not a Comms Omni thread / message not in
 *  its conversation / no picture at `index`; 413 over 30 MB; 415 not PNG/JPEG/WebP (HEIC: send it as JPEG);
 *  502 the chat's media source or Media Studio unreachable; 503 not configured. Under `/hooks/`, so loopback + service token. */
omniApi.post("/hooks/media/comms-to-studio", async (c) => {
  const b = await jsonBody(c);
  if (!b) return bad(c, "a JSON object body is required");
  const threadId = b.thread_id !== undefined ? b.thread_id : b.threadId;
  const messageId = b.message_id !== undefined ? b.message_id : b.messageId;
  if (typeof threadId !== "string" || !threadId || threadId.length > 200) return bad(c, "thread_id: an Omni thread id");
  if (typeof messageId !== "string" || !messageId || messageId.length > 255) return bad(c, "message_id: a message id");
  if (b.index !== undefined && (!Number.isInteger(b.index) || (b.index as number) < 0 || (b.index as number) > 99)) return bad(c, "index: a whole number from 0");
  try {
    return c.json(await sendChatPhotoToStudio(threadId, messageId, (b.index as number | undefined) ?? 0));
  } catch (e) {
    if (e instanceof MediaImportError) return c.json({ error: e.code, detail: e.message }, e.status);
    console.error(`[omni] media comms-to-studio: ${(e as Error)?.message}`);
    return c.json({ error: "internal_error" }, 500);
  }
});

// ── item cards (owner): Needs you's Decide / Approve / In motion ────────────

const CARD_SECTIONS = ["decide", "approve", "motion"] as const;
const validCardVersion = (v: unknown): v is string => typeof v === "string" && /^[a-f0-9]{16}$/.test(v);
const CARD_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;

omniApi.get("/cards", (c) => {
  const section = c.req.query("section");
  if (section !== undefined && section !== "all" && !(CARD_SECTIONS as readonly string[]).includes(section)) return bad(c, "section: decide|approve|motion|all");
  expireApprovals();
  const { cards, counts } = listCardViews(omniConfig.ownerEmail());
  return c.json({ cards: section && section !== "all" ? cards.filter((v) => v.section === section) : cards, counts });
});

omniApi.get("/cards/:id", (c) => {
  const id = c.req.param("id") ?? "";
  expireApprovals();
  settleCardDrafts(omniConfig.ownerEmail());
  const card = CARD_ID_RE.test(id) ? getCard(omniConfig.ownerEmail(), id) : null;
  return card ? c.json({ card: cardView(card) }) : c.json({ error: "not_found" }, 404);
});

omniApi.post("/cards/:id/snooze", async (c) => {
  if (!humanOrigin(c).human) return c.json({ error: "human_origin_required" }, 403);
  const b = await jsonBody(c);
  if (!b) return bad(c, "a JSON object body is required");
  const until = b.until;
  const now = Date.now();
  if (typeof until !== "number" || !Number.isSafeInteger(until) || until <= now || until > now + 30 * 86_400_000) return bad(c, "until: a future timestamp within 30 days");
  try {
    return c.json({ card: cardView(snoozeCard(omniConfig.ownerEmail(), c.req.param("id") ?? "", until, now)) });
  } catch (e) {
    return cardFailure(c, e);
  }
});

omniApi.post("/cards/:id/dismiss", async (c) => {
  if (!humanOrigin(c).human) return c.json({ error: "human_origin_required" }, 403);
  const b = await jsonBody(c);
  if (!b || (b.reason !== "not-needed" && b.reason !== "done")) return bad(c, "reason: not-needed|done");
  try {
    const o = humanOrigin(c);
    expireApprovals();
    return c.json({ card: cardView(dismissCard(omniConfig.ownerEmail(), c.req.param("id") ?? "", b.reason, Date.now(), { via: o.via, device: o.device })) });
  } catch (e) {
    return cardFailure(c, e);
  }
});

omniApi.post("/cards/:id/instruct", async (c) => {
  const o = humanOrigin(c);
  if (!o.human) return c.json({ error: "human_origin_required" }, 403);
  const key = idemKeyOf(c);
  if (!key) return bad(c, "Idempotency-Key header: 8–200 characters of [A-Za-z0-9._:-] (required)");
  const b = await jsonBody(c);
  if (!b || typeof b.text !== "string") return bad(c, "text: required");
  if (!validCardVersion(b.cardVersion)) return bad(c, "cardVersion: the card's version as it was shown");
  const owner = omniConfig.ownerEmail();
  try {
    const r = instructCard(owner, c.req.param("id") ?? "", b.text, key, { via: o.via, device: o.device }, b.cardVersion);
    if (r.replayed) c.header("Idempotent-Replayed", "true");
    else omniAudit({ actor: owner, via: o.via, action: "card.instruct", threadId: (r.body.threadId as string | null) ?? null, status: "ok" });
    return c.json(r.body, r.status);
  } catch (e) {
    return cardFailure(c, e);
  }
});

omniApi.post("/cards/:id/choose", async (c) => {
  const o = humanOrigin(c);
  if (!o.human) return c.json({ error: "human_origin_required" }, 403);
  const key = idemKeyOf(c);
  if (!key) return bad(c, "Idempotency-Key header: 8–200 characters of [A-Za-z0-9._:-] (required)");
  const b = await jsonBody(c);
  if (!b || typeof b.optionId !== "string" || !b.optionId) return bad(c, "optionId: required");
  if (!validCardVersion(b.cardVersion)) return bad(c, "cardVersion: the card's version as it was shown");
  const owner = omniConfig.ownerEmail();
  try {
    const r = await chooseCardOption(owner, c.req.param("id") ?? "", b.optionId, key, { via: o.via }, b.cardVersion);
    if (r.replayed) c.header("Idempotent-Replayed", "true");
    else omniAudit({ actor: owner, via: o.via, action: "card.choose", approvalId: (r.body.approval as { id?: string } | null)?.id ?? null, threadId: (r.body.threadId as string | null) ?? null, status: "ok" });
    return c.json(r.body, r.status);
  } catch (e) {
    return cardFailure(c, e);
  }
});

// ── speaker reviews ("Confirm speakers"; docs/omni-module.md § Speaker reviews) ──────────

function speakerFailure(c: Context, e: unknown): Response {
  if (e instanceof SpeakerReviewError) return c.json({ error: e.code, ...(e.detail ? { detail: e.detail } : {}) }, e.status);
  console.error(`[omni] speaker review: ${(e as Error)?.message}`);
  return c.json({ error: "internal_error" }, 500);
}

/** omni-meet posts one review per meeting. Clips ride as base64 (≤ 600 KB each), so this body cap is its own. */
omniApi.post("/hooks/speaker-reviews", async (c) => {
  const text = await readCapped(c.req.raw, MAX_REVIEW_BODY);
  if (text === null) return c.json({ error: "too_large" }, 413);
  let b: unknown;
  try { b = JSON.parse(text); } catch { return bad(c, "a JSON object body is required"); }
  if (!b || typeof b !== "object" || Array.isArray(b)) return bad(c, "a JSON object body is required");
  const owner = omniConfig.ownerEmail();
  try {
    const input = parseSpeakerReview(b as Record<string, unknown>);
    pruneSpeakerReviews();
    const r = saveSpeakerReview(owner, input);
    const asks = askRows(r.review).length;
    publishNotice({ type: "speaker-review", id: r.review.id, op: r.created ? "created" : "replaced" });
    // One interruption per meeting: a replacement pushes only when the review it replaced asked nothing.
    if (asks > 0 && (r.created || askRows(r.previous!).length === 0)) pushOmni("OMNI_SPEAKERS", r.review.id);
    return c.json({ review: speakerReviewView(r.review) }, r.created ? 201 : 200);
  } catch (e) {
    return speakerFailure(c, e);
  }
});

omniApi.get("/hooks/speaker-reviews/:id", (c) => {
  const review = getSpeakerReview(omniConfig.ownerEmail(), c.req.param("id") ?? "");
  return review ? c.json({ review: speakerReviewView(review) }) : c.json({ error: "not_found" }, 404);
});

/** `status` is for display only: answers are still taken afterwards (corrections, 7 days). */
omniApi.post("/hooks/speaker-reviews/:id/close", async (c) => {
  const b = await jsonBody(c);
  if (!b) return bad(c, "a JSON object body is required");
  try {
    const review = closeSpeakerReview(omniConfig.ownerEmail(), c.req.param("id") ?? "", b.status);
    publishNotice({ type: "speaker-review", id: review.id, op: "closed" });
    return c.json({ review: speakerReviewView(review) });
  } catch (e) {
    return speakerFailure(c, e);
  }
});

omniApi.get("/speaker-reviews", (c) => {
  const status = c.req.query("status") ?? "all";
  if (status !== "open" && status !== "all") return bad(c, "status: open|all");
  pruneSpeakerReviews();
  return c.json({ reviews: listSpeakerReviews(omniConfig.ownerEmail(), status).map(speakerReviewView) });
});

omniApi.get("/speaker-reviews/:id", (c) => {
  const review = getSpeakerReview(omniConfig.ownerEmail(), c.req.param("id") ?? "");
  return review ? c.json({ review: speakerReviewView(review) }) : c.json({ error: "not_found" }, 404);
});

/** The row's clip bytes (AAC in MP4), never cached by anyone in between. */
omniApi.get("/speaker-reviews/:id/rows/:rowId/clip", (c) => {
  const clip = speakerClip(omniConfig.ownerEmail(), c.req.param("id") ?? "", c.req.param("rowId") ?? "");
  if (!clip) return c.json({ error: "not_found" }, 404);
  return new Response(new Uint8Array(clip.bytes), {
    headers: { "Content-Type": "audio/mp4", "Cache-Control": "private, no-store", "Content-Length": String(clip.bytes.byteLength), "X-Content-Type-Options": "nosniff" },
  });
});

omniApi.post("/speaker-reviews/:id/answers", async (c) => {
  if (!humanOrigin(c).human) return c.json({ error: "human_origin_required" }, 403);
  const b = await jsonBody(c);
  if (!b) return bad(c, "a JSON object body is required");
  try {
    const review = answerSpeakerRow(omniConfig.ownerEmail(), c.req.param("id") ?? "", { rowId: b.rowId, choice: b.choice, name: b.name, email: b.email });
    publishNotice({ type: "speaker-review", id: review.id, op: "answered" });
    return c.json({ review: speakerReviewView(review) });
  } catch (e) {
    return speakerFailure(c, e);
  }
});

// ── M3 nudges: hooks only propose, app presses only start private work ─────────
omniApi.get("/nudges", c => c.json({nudges:listNudges(omniConfig.ownerEmail(),c.req.query("later")==="1")}));
omniApi.get("/nudges/settings", c => { const {dial,killed}=nudgeSettings(omniConfig.ownerEmail());return c.json({dial,killed}); });
omniApi.patch("/nudges/settings",async c=>{
 if(!humanOrigin(c).human)return c.json({error:"human_origin_required"},403);
 const b=await jsonBody(c);if(!b)return bad(c,"JSON object required");
 if(b.dial!==undefined&&!(DIALS as readonly unknown[]).includes(b.dial))return bad(c,"invalid dial");
 if(b.killed!==undefined&&typeof b.killed!=="boolean")return bad(c,"killed: boolean");
 setNudgeSettings(omniConfig.ownerEmail(),{...(b.dial!==undefined?{dial:b.dial as typeof DIALS[number]}:{}),...(b.killed!==undefined?{killed:b.killed as boolean}:{})});
 const {dial,killed}=nudgeSettings(omniConfig.ownerEmail());return c.json({dial,killed});
});
omniApi.get("/nudges/audit",c=>c.json({report:latestNudgeAudit(omniConfig.ownerEmail())}));
omniApi.get("/nudges/:id",c=>{const n=getNudge(omniConfig.ownerEmail(),c.req.param("id"));return n?c.json(n):c.json({error:"not_found"},404);});
omniApi.post("/hooks/nudges",async c=>{
 const b=await jsonBody(c);if(!b)return bad(c,"JSON object required");
 const finite=(x:unknown):x is number=>typeof x==="number"&&Number.isFinite(x);
 const text=(x:unknown,max:number):x is string=>typeof x==="string"&&x.trim().length>0&&x.length<=max;
 if(b.operationalSource!==undefined)return bad(c,"operational source requires its dedicated hook");
 if(!text(b.sourceId,128)||!NOTE_ID_RE.test(b.sourceId)||!(NUDGE_KINDS as readonly unknown[]).includes(b.kind)||!text(b.title,200)||!text(b.summary,1000)||!Array.isArray(b.reasons)||b.reasons.length>8||b.reasons.some(x=>!text(x,300))||!finite(b.baseScore)||b.baseScore<0||b.baseScore>1||!finite(b.priority)||b.priority<0||b.priority>1||typeof b.commitment!=="boolean")return bad(c,"invalid nudge candidate");
 for(const field of ["deadline","urgentAt"])if(b[field]!==null&&(!finite(b[field])||!Number.isSafeInteger(b[field] as number)||Number(b[field])<0))return bad(c,`${field}: timestamp or null`);
 if(b.senderId!==null&&(!text(b.senderId,128)||!NOTE_ID_RE.test(b.senderId)))return bad(c,"senderId: note id or null");
 const source=await resolveNote({id:b.sourceId,fresh:true});if(!source?.path||source.tags?.includes("prism-trashed")||source.trashed)return c.json({error:"source_unavailable"},422);
 const presentation=await proactiveNudgePresentation(omniConfig.ownerEmail(),b.sourceId,source.updatedAt);
 // A producer's slug / path title and raw markdown preview become a readable name and plain summary.
 const readable=await readableNudgeText({title:b.title,summary:b.summary},{id:source.id,path:source.path,title:source.title},readNoteContent);
 const n=upsertNudge(omniConfig.ownerEmail(),{...b,...readable,...presentation,sourcePath:source.path} as unknown as Candidate);
 publishNotice({type:"card",id:n.id,op:"nudge"});return c.json(n,201);
});
omniApi.post("/hooks/nudges/operational",async c=>{
 const b=await jsonBody(c),now=Date.now();if(!b)return bad(c,"JSON required");
 let source:Candidate["operationalSource"],sourceId:string,title:string,summary:string,baseScore:number;
 if(b.kind==="job"){
  if(typeof b.jobId!=="string"||!/^[a-f0-9]{12}$/.test(b.jobId)||typeof b.runAt!=="number"||!Number.isSafeInteger(b.runAt)||b.runAt<now-7*86400000||b.runAt>now)return bad(c,"verified job run required");
  try{const job=await hermes.getJob(b.jobId);if(job.last_status!=="error"||Date.parse(String(job.last_run_at))!==b.runAt)return c.json({error:"job_run_changed"},409);}catch(e){return hermesFailure(c,e);}
  source={kind:"job",jobId:b.jobId,runAt:b.runAt};sourceId=`ops_job_${b.jobId}_${b.runAt}`;title="Scheduled job needs attention";summary="The latest run failed. Open Recurring to inspect its status. No automatic retry or outward action has been taken.";baseScore=.7;
 }else if(b.kind==="freshness"){
  if(typeof b.subsystem!=="string"||!Object.hasOwn(FRESHNESS_SUBSYSTEMS,b.subsystem)||typeof b.lastSeen!=="number"||!Number.isSafeInteger(b.lastSeen)||b.lastSeen<0||b.lastSeen>now)return bad(c,"verified freshness subsystem required");
  const subsystem=b.subsystem as keyof typeof FRESHNESS_SUBSYSTEMS;if(b.lastSeen&&now-b.lastSeen<=FRESHNESS_SUBSYSTEMS[subsystem]*3600000)return bad(c,"source is not stale");
  source={kind:"freshness",subsystem,lastSeen:b.lastSeen};sourceId=`ops_freshness_${subsystem.replaceAll("-","_")}_${b.lastSeen}`;title="Pipeline freshness needs attention";summary="The source has exceeded its configured freshness window. Check this pipeline before relying on it.";baseScore=.65;
 }else return bad(c,"operational kind: job|freshness");
 const n=upsertNudge(omniConfig.ownerEmail(),{sourceId,sourcePath:source.kind==="job"?`omni/jobs/${source.jobId}`:`omni/health/${source.subsystem}`,kind:source.kind,operationalSource:source,title,summary,reasons:["Verified source status"],senderId:null,baseScore,priority:.7,deadline:null,urgentAt:null,commitment:false},now);
 publishNotice({type:"card",id:n.id,op:"nudge"});return c.json(n,201);
});
omniApi.post("/nudges/:id/action",async c=>{
 if(!humanOrigin(c).human)return c.json({error:"human_origin_required"},403);
 const b=await jsonBody(c);if(!b)return bad(c,"JSON object required");
 const owner=omniConfig.ownerEmail(),id=c.req.param("id");const n=getNudge(owner,id);if(!n)return c.json({error:"not_found"},404);
 if(!["noise","relevant","dismiss","snooze","seen"].includes(String(b.action)))return bad(c,"invalid action");
 const until=b.until;
 if(b.action==="snooze"&&(typeof until!=="number"||!Number.isSafeInteger(until)||until<=Date.now()||until>Date.now()+30*86400000))return bad(c,"until: future timestamp within 30 days");
 return c.json(nudgeAction(owner,id,b.action as "noise"|"relevant"|"dismiss"|"snooze"|"seen",b.action==="snooze"?until as number:null));
});

/** Meeting evidence comes from the read-only calendar producer; Focus comes from the owner's device. */
omniApi.post("/hooks/nudges/context",async c=>{
 const b=await jsonBody(c);if(!b||typeof b.inMeeting!=="boolean")return bad(c,"inMeeting: boolean");
 const owner=omniConfig.ownerEmail(),now=Date.now(),old=nudgeSettings(owner).context;
 const context:InterruptContext={inMeeting:b.inMeeting,focus:old?.focus??"unknown",meetingObservedAt:now,focusObservedAt:old?.focusObservedAt??0,observedAt:now};
 setNudgeSettings(owner,{context},now);return c.json({ok:true});
});
omniApi.post("/nudges/context",async c=>{
 if(!humanOrigin(c).human||requestVia(c)!=="device")return c.json({error:"device_token_required"},403);
 const b=await jsonBody(c);if(!b||!["none","work","unknown"].includes(String(b.focus)))return bad(c,"focus: none|work|unknown");
 const owner=omniConfig.ownerEmail(),now=Date.now(),old=nudgeSettings(owner).context;
 const context:InterruptContext={inMeeting:old?.inMeeting??true,focus:b.focus as InterruptContext["focus"],meetingObservedAt:old?.meetingObservedAt??0,focusObservedAt:now,observedAt:old?.meetingObservedAt??0};
 setNudgeSettings(owner,{context},now);return c.json({ok:true});
});
const nudgeStarts=new Map<string,Promise<Response>>();
omniApi.post("/nudges/:id/start",async c=>{
 if(!humanOrigin(c).human)return c.json({error:"human_origin_required"},403);
 const b=await jsonBody(c);if(!b||!["draft-reply","start-working"].includes(String(b.action)))return bad(c,"action: draft-reply|start-working");
 const owner=omniConfig.ownerEmail(),id=c.req.param("id"),n=getNudge(owner,id);if(!n)return c.json({error:"not_found"},404);
 if(n.resolved)return c.json({error:"source_resolved"},409);
 const key=idemKeyOf(c);if(!key)return bad(c,"Idempotency-Key required");
 if(nudgeStarts.has(id))return c.json({error:"start_in_progress"},409);
 const work=(async()=>{
  const operational=n.candidate.operationalSource;
  if(operational&&b.action==="draft-reply")return bad(c,"operational sources support private investigation only");
  if(!operational){const source=await resolveNote({id:n.candidate.sourceId,fresh:true});if(!source||source.tags?.includes("prism-trashed")||source.trashed)return c.json({error:"source_unavailable"},422);}
  if(operational?.kind==="job"){
   try{const job=await hermes.getJob(operational.jobId);if(job.last_status!=="error"||Date.parse(String(job.last_run_at))!==operational.runAt)return c.json({error:"job_run_changed"},409);}catch(e){return hermesFailure(c,e);}
  }
  let threadId=n.threadId;
  if(!threadId){
   threadId=newId("omni");
   try{await hermes.createSession({id:threadId,title:n.candidate.title.slice(0,100)});}catch(e){return hermesFailure(c,e);}
   ensureThread({id:threadId,title:n.candidate.title,taskNoteId:operational?null:n.candidate.sourceId,source:"nudge"});
   bindNudgeThread(owner,id,threadId);
  }
  const instruction=b.action==="draft-reply"?"Read the source and prepare a reply draft for my review. Propose it with omni_propose; do not send, publish or execute anything.":"Read the source and help me start working on this item. Explain the next useful step. Do not send, publish or execute anything.";
  const prompt=operational?`Investigate this operational source privately: ${JSON.stringify(operational)}. ${n.candidate.summary} Check current status before proposing a fix. Do not send, publish, retry or execute anything without my review.`:withNotes(instruction,[n.candidate.sourceId]);
  const r=startTurn(threadId,prompt,`nudge-${sha256(`${id}:${b.action}:${key}`)}`);
  if("turn" in r && humanOrigin(c).human)recordProactiveOwnerTurn(owner,threadId,r.turn.id);
  publishNotice({type:"thread",id:threadId,op:"nudge-started"});
  return c.json({threadId,turnId:"turn" in r?r.turn.id:"replay" in r?r.replay.id:r.active.id});
 })();nudgeStarts.set(id,work);try{return await work;}finally{nudgeStarts.delete(id);}
});

/** These hooks expose IDs/counts only to the already authenticated loopback producer. */
omniApi.get("/hooks/nudges/jobs",async c=>{
 try { const jobs=await hermes.listJobs(true);if(jobs.length>=500)return c.json({error:"jobs_incomplete"},503);
 return c.json({complete:true,jobs:jobs.map(j=>({id:j.id,last_run_at:j.last_run_at,last_status:j.last_status}))}); }catch(e){return hermesFailure(c,e);}
});
omniApi.get("/hooks/nudges/sources",c=>c.json(priorNudgeSources(omniConfig.ownerEmail())));
omniApi.post("/hooks/nudges/resolve",async c=>{
 const b=await jsonBody(c);if(!b||b.complete!==true||!Array.isArray(b.sourceIds)||b.sourceIds.length>5000||b.sourceIds.some(id=>typeof id!=="string"||!NOTE_ID_RE.test(id)))return bad(c,"complete verified resolution IDs required");
 for(const id of new Set(b.sourceIds as string[])){resolveCardSource(omniConfig.ownerEmail(),id);const resolved=resolveNudgeSource(omniConfig.ownerEmail(),id);if(resolved)publishNotice({type:"card",id:resolved,op:"nudge"});}
 return c.json({resolved:new Set(b.sourceIds as string[]).size});
});
omniApi.post("/hooks/nudges/audit",async c=>{
 const b=await jsonBody(c),now=Date.now();
 if(!b||b.complete!==true||typeof b.since!=="number"||!Number.isSafeInteger(b.since)||b.since<now-8*86400000||b.since>now||!Array.isArray(b.replies)||b.replies.length>5000||typeof b.unknownChat!=="number"||!Number.isSafeInteger(b.unknownChat)||b.unknownChat<0||b.unknownChat>50000)return bad(c,"complete weekly reply evidence required");
 const since=b.since;
 if(b.replies.some(r=>!r||typeof r!=="object"||typeof r.sourceId!=="string"||!NOTE_ID_RE.test(r.sourceId)||!Number.isSafeInteger(r.repliedAt)||r.repliedAt<since||r.repliedAt>now||!Number.isSafeInteger(r.inboundAt)||r.inboundAt<since||r.inboundAt>r.repliedAt))return bad(c,"complete dated weekly reply evidence required");
 const report=nudgeWeeklyAudit(omniConfig.ownerEmail(),b.replies as {sourceId:string;repliedAt:number;inboundAt:number}[],since,now,b.unknownChat as number);
 publishNotice({type:"card",id:"nudge-audit",op:"nudge"});return c.json(report);
});

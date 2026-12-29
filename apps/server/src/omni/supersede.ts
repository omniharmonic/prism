/**
 * Omni replaces its own draft (owner request 2026-12-07: on 2026-12-06 two dead drafts sat in
 * "Needs you" beside the one that worked). A proposal may name earlier drafts it `supersedes`;
 * they are withdrawn in the same step the replacement is stored.
 *
 * What this can do, and nothing more:
 *  - WITHDRAW (status `cancelled`, via `agent-superseded`, `superseded_by` = the replacement). It
 *    is never a decision to send: there is no path from here to `approved`, and a closed approval
 *    is terminal (every decision and the claim require `pending`).
 *  - Only a draft this agent proposed (audit: `approval.propose` by `hermes` over the service
 *    token), in the SAME Omni thread as the replacement, that the owner has not edited (an edit
 *    is a new approval with `revises`), and that is not a paused tool call or a sign-in request.
 *  - A draft that already went out, or may have (`approved`, `sent`, `unknown`), refuses the whole
 *    proposal: the agent must not "replace" a message that was sent with a second one unasked.
 *    One that is already closed (cancelled, expired, revised, failed) has nothing to withdraw.
 * The owner sees it: an audit row per withdrawn draft with the reason, the withdrawn card reads
 * "replaced", and the replacement's view lists what it replaced (`replaces`).
 */
import { createHash } from "node:crypto";
import { db } from "../db";
import { ApprovalInputError, approvalView, closeApproval, getApproval, type Approval } from "./approvals";
import { getThread, omniAudit } from "./store";
import { emit } from "./turns";
import { publishNotice } from "./bus";

export const SUPERSEDED_VIA = "agent-superseded";
const MAX_SUPERSEDES = 5;
const MAX_REASON = 200;
const ID_RE = /^apr_[A-Za-z0-9]{8,64}$/;

const proposedByAgent = (id: string): boolean =>
  !!db.prepare("SELECT 1 FROM omni_audit WHERE approval_id = ? AND action = 'approval.propose' AND actor = 'hermes' AND via = 'service-token' AND status = 'ok' LIMIT 1").get(id);

export interface SupersedePlan { withdraw: Approval[]; skipped: Array<{ id: string; status: string }>; reason: string | null }

/** Check a proposal's `supersedes` BEFORE anything is stored. Throws ApprovalInputError (nothing proposed). */
export function planSupersede(owner: string, threadId: string | null, raw: unknown, rawReason: unknown): SupersedePlan | null {
  if (raw === undefined || raw === null) return null;
  const ids = typeof raw === "string" ? [raw] : raw;
  if (!Array.isArray(ids) || ids.length === 0 || ids.length > MAX_SUPERSEDES || ids.some((x) => typeof x !== "string" || !ID_RE.test(x))) {
    throw new ApprovalInputError(`supersedes: one approval id, or a list of at most ${MAX_SUPERSEDES}`);
  }
  if (rawReason !== undefined && rawReason !== null && typeof rawReason !== "string") throw new ApprovalInputError("supersedesReason: must be a string");
  const reason = typeof rawReason === "string" && rawReason.trim() ? rawReason.replace(/[\r\n]+/g, " ").trim().slice(0, MAX_REASON) : null;
  if (!threadId) throw new ApprovalInputError("supersedes: only a draft proposed in an Omni conversation can replace an earlier one from that conversation");
  const plan: SupersedePlan = { withdraw: [], skipped: [], reason };
  for (const id of [...new Set(ids as string[])]) {
    const a = getApproval(owner, id);
    // One answer for "no such draft" and "not yours": nothing is learned about other drafts.
    if (!a || a.threadId !== threadId || a.kind === "command" || a.kind === "device-sign-in" || a.revises !== null || !proposedByAgent(id)) {
      throw new ApprovalInputError(`supersedes: ${id} is not a draft you proposed in this conversation (or the owner has edited it). Nothing was proposed`);
    }
    if (a.status === "approved" || a.status === "sent" || a.status === "unknown") {
      throw new ApprovalInputError(`supersedes: ${id} was already approved (status ${a.status}); it has gone out or may have. It cannot be withdrawn, and nothing was proposed. Tell the owner instead of drafting a replacement`);
    }
    if (a.status === "pending") plan.withdraw.push(a);
    else plan.skipped.push({ id, status: a.status });
  }
  return plan;
}

/** Withdraw the planned drafts in favour of `replacement`. Returns the ids actually withdrawn. */
export function applySupersede(owner: string, plan: SupersedePlan, replacement: Approval): string[] {
  const done: string[] = [];
  for (const a of plan.withdraw) {
    const key = `superseded-${createHash("sha256").update(`${a.id}:${replacement.id}`).digest("hex").slice(0, 40)}`;
    // Still pending at this instant (the owner may have decided it meanwhile: then it stays his decision).
    if (!closeApproval(a.id, "cancelled", SUPERSEDED_VIA, null, key, replacement.id)) continue;
    done.push(a.id);
    try {
      omniAudit({ actor: "hermes", via: SUPERSEDED_VIA, action: "approval.withdraw", approvalId: a.id, threadId: a.threadId, digest: a.digest, status: "ok", error: `replaced by ${replacement.id}${plan.reason ? `: ${plan.reason}` : ""}` });
      publishNotice({ type: "approval", id: a.id, op: "cancelled", threadId: a.threadId ?? undefined });
      if (a.threadId && getThread(a.threadId)) emit(a.threadId, null, { t: "approval", approval: approvalView(getApproval(owner, a.id)!) });
    } catch (e) {
      console.error("omni: withdrawn draft side effects failed", a.id, e);
    }
  }
  return done;
}

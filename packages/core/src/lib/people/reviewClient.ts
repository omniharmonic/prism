/**
 * People review — the server owner's screen for the identity layer's decisions
 * (`/api/admin/people/*`, routes/people-admin.ts: server owner by e-mail, CSRF on
 * every write; a merge write also needs a person's session or device).
 *
 *  - merge recommendations (agents, MCP `prism_people_recommend_merge`) and detected
 *    duplicate pairs: `GET /people/duplicates`, `POST /people/merge` (dry run first),
 *    `POST /people/recommendations/:id/dismiss`
 *  - "not the same person": `GET|POST|DELETE /people/not-duplicates`
 *  - the review queue: `GET /people/candidates`, `POST /people/candidates/:id/resolve|dismiss`
 *
 * Everything goes through `serverFetch` (PWA cookie and native bearer alike). Shells
 * without a Prism Server never mount the screen.
 */
import { serverFetch } from "../transport/serverFetch";
import { serverContextHeaders } from "../import-export/client";

export interface PersonRef { name: string; path: string | null; merged: boolean }
export type PeopleRefs = Record<string, PersonRef>;

export type DuplicateStrength = "strong" | "medium" | "weak";
export interface DuplicatePerson { id: string; name: string; path: string | null; links: number }
export interface DuplicatePair { a: DuplicatePerson; b: DuplicatePerson; strength: DuplicateStrength; evidence: string[]; suggestedCanonicalId: string }
export interface MergeRecommendation {
  id: string; personIds: [string, string]; canonicalId: string; rationale: string; confidence: number; detected: boolean;
  status: string; credentialId: string; createdAt: string; updatedAt: string;
}
export interface DuplicatesPage {
  pairs: DuplicatePair[]; total: number; counts: Record<DuplicateStrength, number>; next: number | null;
  recommendations: MergeRecommendation[]; recommendationsTotal: number; people: PeopleRefs;
}
export interface NotDuplicate { personIds: [string, string]; decidedBy: string; createdAt: string }

export interface ReviewCandidate {
  id: string; sourceNoteId: string; relationship: string;
  key: { kind: string; value: string; hash: string };
  display: string | null; candidateIds: string[]; reason: string; origin: string; status: string;
  resolvedPersonId: string | null; createdAt: string; updatedAt: string;
}
export interface CandidatesPage { candidates: ReviewCandidate[]; next: string | null; open: { total: number; byReason: Record<string, number> }; people: PeopleRefs }

export interface MergeReport {
  dryRun: boolean; canonicalId: string; secondaryId: string;
  expect: { canonicalUpdatedAt: string | null; secondaryUpdatedAt: string | null };
  resumed: boolean; identities: Record<string, number>; skippedFields: string[]; leftOnSecondary: string[];
  bodyAppended: boolean; bodySkippedLive: boolean; linksWithMetadata: number;
  outbound: number; inbound: number; alreadyPresent: number; notesToWrite: number; notesWritten: number;
  conflicts: number; errors: number; noStamp: number; aborted: boolean; tombstoned: boolean; complete: boolean;
}
export interface MergeResponse {
  merge: MergeReport;
  pair: { strength: DuplicateStrength; evidence: string[] } | null;
  requiresConfirmUnrelated: boolean;
  warnings?: string[];
  blocked?: string;
}

export class PeopleReviewError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) {
    super(message);
  }
}

const COPY: Record<string, string> = {
  busy: "Another people job is running. Try again in a moment.",
  stale: "One of these notes changed since the preview. Preview again before merging.",
  conflict: "One of these notes changed meanwhile. Reload and try again.",
  not_found: "That note or row no longer exists.",
  not_a_duplicate: "These two notes share no identity. Tick “They are the same person” to merge them anyway.",
  weak_match: "These two only look alike by name. Tick “They are the same person” to merge them anyway.",
  owner_is_secondary: "Your own person note can only be the one that stays.",
  agent_origin_refused: "A merge must be confirmed from a signed-in browser or device.",
  people_unavailable: "The vault did not answer. Try again in a moment.",
  forbidden: "Only the server owner can review people.",
};

export function peopleReviewApi(headers: () => Record<string, string> = serverContextHeaders) {
  const call = async <T>(method: string, path: string, body?: unknown): Promise<T> => {
    let r: Response;
    try {
      r = await serverFetch(`/api/admin/people${path}`, {
        method,
        headers: { ...headers(), ...(body !== undefined ? { "Content-Type": "application/json" } : {}) },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      });
    } catch {
      throw new PeopleReviewError(0, "unreachable", "The server could not be reached.");
    }
    const json = (await r.json().catch(() => ({}))) as Record<string, unknown>;
    if (!r.ok) {
      const code = typeof json.error === "string" ? json.error : "error";
      throw new PeopleReviewError(r.status, code, COPY[code] ?? (typeof json.detail === "string" ? json.detail : `The server answered ${r.status}.`));
    }
    return json as T;
  };
  return {
    duplicates: () => call<DuplicatesPage>("GET", "/duplicates?limit=200"),
    notDuplicates: () => call<{ pairs: NotDuplicate[]; people: PeopleRefs }>("GET", "/not-duplicates"),
    markNotDuplicate: (personIds: [string, string]) => call<{ ok: true; recorded: boolean; recommendationsClosed: number }>("POST", "/not-duplicates", { personIds }),
    unmarkNotDuplicate: (personIds: [string, string]) => call<{ ok: true }>("DELETE", "/not-duplicates", { personIds }),
    dismissRecommendation: (id: string) => call<{ ok: true }>("POST", `/recommendations/${encodeURIComponent(id)}/dismiss`, {}),
    previewMerge: (personIds: [string, string], canonicalId: string) => call<MergeResponse>("POST", "/merge", { personIds, canonicalId, dryRun: true }),
    merge: (personIds: [string, string], canonicalId: string, expect: { canonicalUpdatedAt: string; secondaryUpdatedAt: string }, confirmUnrelated: boolean) =>
      call<MergeResponse>("POST", "/merge", { personIds, canonicalId, dryRun: false, expect, ...(confirmUnrelated ? { confirmUnrelated: true } : {}) }),
    candidates: (after?: string | null) => call<CandidatesPage>("GET", `/candidates?limit=100${after ? `&after=${encodeURIComponent(after)}` : ""}`),
    resolveCandidate: (id: string, personId: string, o: { addIdentity: boolean; applyToKey: boolean }) =>
      call<{ ok: true; resolved: number; linked: number; alreadyLinked: number; conflicts: number; missing: number; noStamp: number; errors: number; identityAdded: boolean }>("POST", `/candidates/${encodeURIComponent(id)}/resolve`, { personId, addIdentity: o.addIdentity, applyToKey: o.applyToKey }),
    dismissCandidate: (id: string, applyToKey: boolean) => call<{ ok: true; dismissed: number }>("POST", `/candidates/${encodeURIComponent(id)}/dismiss`, { applyToKey }),
  };
}
export type PeopleReviewApi = ReturnType<typeof peopleReviewApi>;

/** One merge decision on screen: a recommendation (with the agent's reasoning) or a detected pair. */
export interface MergeItem {
  key: string;
  personIds: [string, string];
  suggestedCanonicalId: string;
  recommendation: MergeRecommendation | null;
  pair: DuplicatePair | null;
}

const pairKey = (a: string, b: string) => [a, b].sort().join("\u0000");

/** Recommendations first (newest first), each joined with its detected pair; then the other pairs, strongest first. */
export function mergeItems(page: Pick<DuplicatesPage, "pairs" | "recommendations">): MergeItem[] {
  const pairs = new Map(page.pairs.map((p) => [pairKey(p.a.id, p.b.id), p] as const));
  const out: MergeItem[] = [];
  const seen = new Set<string>();
  for (const r of page.recommendations) {
    const k = pairKey(r.personIds[0], r.personIds[1]);
    if (seen.has(k)) continue;
    seen.add(k);
    out.push({ key: `r:${r.id}`, personIds: r.personIds, suggestedCanonicalId: r.canonicalId, recommendation: r, pair: pairs.get(k) ?? null });
  }
  for (const [k, p] of pairs) {
    if (seen.has(k)) continue;
    seen.add(k);
    out.push({ key: `p:${k}`, personIds: [p.a.id, p.b.id], suggestedCanonicalId: p.suggestedCanonicalId, recommendation: null, pair: p });
  }
  return out;
}

/** Plain words for the detector's evidence kinds. */
export const EVIDENCE_LABEL: Record<string, string> = {
  email: "same email address",
  matrix: "same Matrix id",
  telegram: "same Telegram id",
  phone: "same phone number",
  handle: "same chat handle",
  "email-derived-name": "named after the other's address",
  "email-as-name": "name is the other's address",
  name: "same name",
  "abbreviated-name": "abbreviated name",
};

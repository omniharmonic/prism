/**
 * People review fixture: the real PeopleReview screen over an in-page fake of the
 * owner routes (/api/admin/people/*) and a fake vault client (fictional people only).
 *
 *   (default)   one agent recommendation, one detected pair, two review-queue rows
 *   ?forbidden  every admin route answers 403 (anyone but the server owner)
 *   ?dark
 * `window.prismPeopleReview`: `calls` (every request), `state` (what the "server" holds).
 */
import React from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { VaultClientProvider, setServerFetch, setTransferContextHeaders, type VaultClient, type Note } from "@prism/core";
import PeopleReview from "../../../packages/core/src/components/people/PeopleReview";
import "../../../packages/core/src/styles/tokens.css";
import "../../../packages/core/src/styles/glass.css";
import "../../../packages/core/src/styles/typography.css";
import "../../../packages/core/src/styles/workspace.css";

const params = new URLSearchParams(location.search);
if (params.has("dark")) { document.documentElement.classList.remove("light"); document.documentElement.classList.add("dark"); }

const person = (id: string, name: string, metadata: Record<string, unknown>, content = ""): Note => ({
  id, path: `vault/people/${name}`, content, metadata: { name, ...metadata }, createdAt: "2026-05-01T10:00:00.000Z", updatedAt: `2026-11-0${id.length % 9 + 1}T10:00:00.000Z`, tags: ["person"],
});
const NOTES: Record<string, Note> = {
  p1: person("p1", "Robin Sample", { email: "robin@example.test", organization: "Example Garden" }, "<h1>Robin Sample</h1><p>Runs the seed library.</p>"),
  p2: person("p2", "Robin Samples", { email: "robin@example.test" }),
  p3: person("p3", "Quinn Placeholder", { telegram: "4400001" }),
  p4: person("p4", "Deleted account 4400001", { telegram: "4400001" }),
  p5: person("p5", "Avery Fictional", { email: "avery@example.test" }),
};
const refs = (ids: string[]) => Object.fromEntries(ids.filter((id) => NOTES[id]).map((id) => [id, { name: NOTES[id]!.metadata!.name, path: NOTES[id]!.path, merged: false }]));

const state = {
  recommendations: [
    { id: "rec1", personIds: ["p3", "p4"], canonicalId: "p3", rationale: "Same Telegram id; the deleted account wrote in the same group the week before Quinn's account appeared.", confidence: 0.82, detected: true, status: "open", credentialId: "c1", createdAt: "2026-12-01T09:00:00.000Z", updatedAt: "2026-12-01T09:00:00.000Z" },
  ],
  pairs: [
    { a: { id: "p1", name: "Robin Sample", path: NOTES.p1!.path, links: 48 }, b: { id: "p2", name: "Robin Samples", path: NOTES.p2!.path, links: 3 }, strength: "strong", evidence: ["email"], suggestedCanonicalId: "p1" },
    { a: { id: "p3", name: "Quinn Placeholder", path: NOTES.p3!.path, links: 12 }, b: { id: "p4", name: "Deleted account 4400001", path: NOTES.p4!.path, links: 1 }, strength: "strong", evidence: ["telegram"], suggestedCanonicalId: "p3" },
  ],
  notSame: [] as Array<{ personIds: [string, string]; decidedBy: string; createdAt: string }>,
  candidates: [
    { id: "c-a", sourceNoteId: "thread-1", relationship: "messages-with", key: { kind: "phone", value: "+15550100", hash: "h1" }, display: "Jordan Example", candidateIds: ["p5"], reason: "name-only", origin: "backfill:threads", status: "open", resolvedPersonId: null, createdAt: "2026-12-01T08:00:00.000Z", updatedAt: "2026-12-01T08:00:00.000Z" },
    { id: "c-b", sourceNoteId: "email-1", relationship: "email-from", key: { kind: "email", value: "news@example.test", hash: "h2" }, display: "Example News", candidateIds: ["p1", "p2"], reason: "ambiguous-key", origin: "backfill:emails", status: "open", resolvedPersonId: null, createdAt: "2026-12-01T07:00:00.000Z", updatedAt: "2026-12-01T07:00:00.000Z" },
  ],
  merged: [] as string[],
};
const calls: Array<{ method: string; path: string; body: Record<string, unknown> | null }> = [];
Object.assign(window, { prismPeopleReview: { calls, state } });
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const key = (a: string, b: string) => [a, b].sort().join("|");

setTransferContextHeaders(() => ({ "X-Prism-Vault": "primary" }));
setServerFetch(async (input, init = {}) => {
  const url = new URL(input, location.origin);
  const method = (init.method ?? "GET").toUpperCase();
  const body = typeof init.body === "string" ? (JSON.parse(init.body) as Record<string, unknown>) : null;
  calls.push({ method, path: url.pathname, body });
  if (params.has("forbidden")) return json({ error: "forbidden" }, 403);
  const p = url.pathname.replace("/api/admin/people", "");
  const ruled = new Set(state.notSame.map((x) => key(...x.personIds)));
  if (p === "/duplicates") {
    const pairs = state.pairs.filter((x) => !ruled.has(key(x.a.id, x.b.id)) && !state.merged.includes(x.b.id));
    const recs = state.recommendations.filter((r) => r.status === "open");
    return json({ pairs, total: pairs.length, counts: { strong: pairs.length, medium: 0, weak: 0 }, next: null, recommendations: recs, recommendationsTotal: recs.length, people: refs(recs.flatMap((r) => r.personIds)) });
  }
  if (p === "/not-duplicates") {
    const ids = body?.personIds as [string, string] | undefined;
    if (method === "GET") return json({ pairs: state.notSame, people: refs(state.notSame.flatMap((x) => x.personIds)) });
    if (method === "POST") {
      state.notSame.unshift({ personIds: [...ids!].sort() as [string, string], decidedBy: "owner", createdAt: "2026-12-01T12:00:00.000Z" });
      let closed = 0;
      for (const r of state.recommendations) if (r.status === "open" && key(...(r.personIds as [string, string])) === key(...ids!)) { r.status = "dismissed"; closed++; }
      return json({ ok: true, recorded: true, recommendationsClosed: closed });
    }
    if (method === "DELETE") { state.notSame = state.notSame.filter((x) => key(...x.personIds) !== key(...ids!)); return json({ ok: true, removed: true }); }
  }
  const dismissRec = /^\/recommendations\/([^/]+)\/dismiss$/.exec(p);
  if (dismissRec) { const r = state.recommendations.find((x) => x.id === dismissRec[1]); if (r) r.status = "dismissed"; return json({ ok: true }); }
  if (p === "/merge") {
    const [a, b] = body!.personIds as [string, string];
    const canonicalId = body!.canonicalId as string;
    const secondaryId = a === canonicalId ? b : a;
    const expect = { canonicalUpdatedAt: NOTES[canonicalId]!.updatedAt, secondaryUpdatedAt: NOTES[secondaryId]!.updatedAt };
    const write = body!.dryRun === false;
    if (write) {
      const e = body!.expect as typeof expect;
      if (e.canonicalUpdatedAt !== expect.canonicalUpdatedAt || e.secondaryUpdatedAt !== expect.secondaryUpdatedAt) return json({ error: "stale" }, 409);
      state.merged.push(secondaryId);
      for (const r of state.recommendations) if (r.personIds.includes(secondaryId)) r.status = "merged";
    }
    return json({
      merge: { dryRun: !write, canonicalId, secondaryId, expect, resumed: false, identities: { email: 0, telegram: canonicalId === "p3" ? 0 : 1 }, skippedFields: [], leftOnSecondary: [], bodyAppended: false, bodySkippedLive: false, linksWithMetadata: 0, outbound: 2, inbound: 1, alreadyPresent: 0, notesToWrite: 4, notesWritten: write ? 4 : 0, conflicts: 0, errors: 0, noStamp: 0, aborted: false, tombstoned: write, complete: write },
      pair: { strength: "strong", evidence: ["telegram"] }, requiresConfirmUnrelated: false,
    });
  }
  if (p === "/candidates") {
    const open = state.candidates.filter((c) => c.status === "open");
    return json({ candidates: open, next: null, open: { total: open.length, byReason: {} }, people: refs(open.flatMap((c) => c.candidateIds)) });
  }
  const cand = /^\/candidates\/([^/]+)\/(resolve|dismiss)$/.exec(p);
  if (cand) {
    const c = state.candidates.find((x) => x.id === cand[1]);
    if (!c) return json({ error: "not_found" }, 404);
    c.status = cand[2] === "resolve" ? "resolved" : "dismissed";
    return cand[2] === "resolve"
      ? json({ ok: true, personId: body!.personId, resolved: 1, linked: 1, alreadyLinked: 0, conflicts: 0, missing: 0, noStamp: 0, errors: 0, identityAdded: body!.addIdentity === true })
      : json({ ok: true, dismissed: 1 });
  }
  return json({ error: "not_found" }, 404);
});

const vault = {
  getNote: async (id: string) => { const n = NOTES[id]; if (!n) throw new Error("not found"); return n; },
  listPeople: async (q?: string) => ({ people: Object.values(NOTES).filter((n) => String(n.metadata!.name).toLowerCase().includes((q ?? "").toLowerCase())).map((n) => ({ id: n.id, name: String(n.metadata!.name), path: n.path, role: null, identities: [] })), next: null }),
} as unknown as VaultClient;

createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    <QueryClientProvider client={new QueryClient()}>
      <VaultClientProvider client={vault}>
        <main style={{ minHeight: "100dvh", background: "var(--bg-base)", color: "var(--text-primary)" }}>
          <PeopleReview />
        </main>
      </VaultClientProvider>
    </QueryClientProvider>
  </React.StrictMode>,
);

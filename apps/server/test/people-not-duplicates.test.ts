/**
 * "Not the same person" (people-not-duplicates.ts + /api/admin/people/not-duplicates)
 * and the person names the owner's People review screen reads from the listings.
 * Fictional people only.
 */
import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { config } from "../src/config";
import { db, ensureUser, setMembership } from "../src/db";
import { adminApi } from "../src/routes/admin";
import { enqueueCandidate } from "../src/identity-store";
import { recommendMerge } from "../src/people-agent-store";
import { duplicatePairs } from "../src/people-review-service";
import { _resetPeopleCache } from "../src/people-cache";
import { _resetPeopleLock } from "../src/people-lock";
import { installFakeVault, makeSession, resetDb, sessionCookie, type FakeVault } from "./helpers";

const OWNER = config.ownerEmail;
const ADMIN = "admin@test.local";
let fv: FakeVault;
const owner = () => ({ cookie: sessionCookie(makeSession(OWNER)), "content-type": "application/json" });

beforeEach(() => {
  resetDb();
  _resetPeopleCache();
  _resetPeopleLock();
  fv = installFakeVault();
  ensureUser(ADMIN);
  setMembership("primary", ADMIN, "admin", null);
  // Two notes sharing one address (a strong pair), plus a third person.
  fv.put({ id: "p1", path: "vault/people/Robin Sample", tags: ["person"], metadata: { name: "Robin Sample", email: "robin@example.test" } });
  fv.put({ id: "p2", path: "vault/people/Robin Samples", tags: ["person"], metadata: { name: "Robin Samples", email: "robin@example.test" } });
  fv.put({ id: "p3", path: "vault/people/Quinn Placeholder", tags: ["person"], metadata: { name: "Quinn Placeholder" } });
  fv.put({ id: "e1", path: "vault/messages/email/one", tags: ["email"], metadata: { subject: "Hello", from: "R <robin@example.test>" } });
});
afterEach(() => fv.restore());

const recommend = (a: string, b: string) =>
  recommendMerge({ vaultId: "primary", a, b, canonicalId: a, rationale: "Same address on both notes, same signature.", confidence: 0.8, detected: true, capKey: "k", credentialId: "c" });

test("marking a pair not the same person removes it from duplicates and closes its recommendation", async () => {
  assert.equal((await duplicatePairs("primary")).length, 1, "the shared address is a detected pair");
  const rec = recommend("p1", "p2");
  assert.equal(rec.result, "created");

  const res = await adminApi.request("/people/not-duplicates", { method: "POST", headers: owner(), body: JSON.stringify({ personIds: ["p2", "p1"] }) });
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { ok: true, recorded: true, recommendationsClosed: 1 });

  const dup = (await (await adminApi.request("/people/duplicates", { headers: owner() })).json()) as { pairs: unknown[]; recommendations: unknown[]; counts: Record<string, number> };
  assert.equal(dup.pairs.length, 0, "the pair is no longer offered");
  assert.equal(dup.counts.strong, 0);
  assert.equal(dup.recommendations.length, 0, "its recommendation is closed");
  assert.equal((db.prepare("SELECT status FROM people_merge_recommendations WHERE id = ?").get(rec.recommendation.id) as { status: string }).status, "dismissed");

  // An agent recommending it again is refused, and nothing opens.
  assert.equal(recommend("p1", "p2").result, "closed");

  // Recording twice is harmless; the list names both people.
  const again = (await (await adminApi.request("/people/not-duplicates", { method: "POST", headers: owner(), body: JSON.stringify({ personIds: ["p1", "p2"] }) })).json()) as { recorded: boolean };
  assert.equal(again.recorded, false);
  const list = (await (await adminApi.request("/people/not-duplicates", { headers: owner() })).json()) as { pairs: Array<{ personIds: string[] }>; people: Record<string, { name: string }> };
  assert.deepEqual(list.pairs.map((p) => p.personIds), [["p1", "p2"]]);
  assert.equal(list.people.p1!.name, "Robin Sample");
  assert.equal(list.people.p2!.name, "Robin Samples");

  // No note was written.
  assert.equal(fv.calls.filter((x) => x.method !== "GET").length, 0);

  // Undo brings the pair back.
  assert.equal((await adminApi.request("/people/not-duplicates", { method: "DELETE", headers: owner(), body: JSON.stringify({ personIds: ["p1", "p2"] }) })).status, 200);
  assert.equal((await adminApi.request("/people/not-duplicates", { method: "DELETE", headers: owner(), body: JSON.stringify({ personIds: ["p1", "p2"] }) })).status, 404);
  assert.equal((await duplicatePairs("primary")).length, 1);
});

test("a merge of a ruled-out pair needs confirmUnrelated and says why", async () => {
  await adminApi.request("/people/not-duplicates", { method: "POST", headers: owner(), body: JSON.stringify({ personIds: ["p1", "p2"] }) });
  const dry = (await (await adminApi.request("/people/merge", { method: "POST", headers: owner(), body: JSON.stringify({ personIds: ["p1", "p2"], canonicalId: "p1" }) })).json()) as {
    requiresConfirmUnrelated: boolean;
    warnings?: string[];
    merge: { expect: unknown };
  };
  assert.equal(dry.requiresConfirmUnrelated, true);
  assert.ok(dry.warnings?.some((w) => w.includes("NOT THE SAME PERSON")));
  const write = await adminApi.request("/people/merge", { method: "POST", headers: owner(), body: JSON.stringify({ personIds: ["p1", "p2"], canonicalId: "p1", dryRun: false, expect: dry.merge.expect }) });
  assert.equal(write.status, 409, "the write is refused without confirmUnrelated");
});

test("not-duplicates validates input, refuses unknown notes and non-owners", async () => {
  const post = (body: unknown, headers: Record<string, string> = owner()) => adminApi.request("/people/not-duplicates", { method: "POST", headers, body: JSON.stringify(body) });
  assert.equal((await post({ personIds: ["p1"] })).status, 400);
  assert.equal((await post({ personIds: ["p1", "p1"] })).status, 400);
  assert.equal((await post({ personIds: ["p1", "nope"] })).status, 404);
  assert.equal((await post({ personIds: ["p1", "p3"] }, { cookie: sessionCookie(makeSession(ADMIN)), "content-type": "application/json" })).status, 403, "a vault admin is not the server owner");
  // The CSRF guard of the admin router: a cross-site POST is refused.
  assert.equal((await post({ personIds: ["p1", "p3"] }, { ...owner(), "sec-fetch-site": "cross-site" })).status, 403);
  assert.equal((db.prepare("SELECT count(*) n FROM people_not_duplicates").get() as { n: number }).n, 0);
});

test("the candidate listing names the people it offers", async () => {
  enqueueCandidate({ vaultId: "primary", sourceNoteId: "e1", relationship: "email-from", key: { kind: "email", value: "robin@example.test" }, candidateIds: ["p1", "p2"], reason: "ambiguous-key", origin: "backfill:emails" });
  const body = (await (await adminApi.request("/people/candidates", { headers: owner() })).json()) as { candidates: Array<{ candidateIds: string[] }>; people: Record<string, { name: string; path: string; merged: boolean }> };
  assert.equal(body.candidates.length, 1);
  assert.deepEqual(body.people.p1, { name: "Robin Sample", path: "vault/people/Robin Sample", merged: false });
  assert.equal(body.people.p2!.name, "Robin Samples");
  assert.equal(body.people.p3, undefined, "only the ids the page names");
});

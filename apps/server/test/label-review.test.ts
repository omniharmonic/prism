/**
 * Label review (src/label-review.ts, routes/label-review.ts): what is listed for checking, that a
 * decision is one write on what the person saw, that a fixed rule's verdict never moves in bulk,
 * that everything can be taken back, and that only the owner in person decides.
 */
import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { createApp } from "../src/app";
import { resolveVaultEntry } from "../src/db";
import { resetTreeForTests } from "../src/tree";
import { resetPagesForTests } from "../src/pages";
import { foundSets, parseSet, resetLabelReviewForTests, type LabelRow, type Listing, type Outcome } from "../src/label-review";
import { deviceAuth, installFakeVault, makeSession, resetDb, sessionCookie, type FakeVault } from "./helpers";

let fv: FakeVault;
const app = createApp();
const W = "scope-work", P = "scope-personal";
const SET = { id: "scope", name: "Work or personal", prefix: "scope", labels: [{ tag: W, name: "Work" }, { tag: P, name: "Personal" }] };
const at = (day: number) => `2026-01-${String(day).padStart(2, "0")}T00:00:00.000Z`;
const put = (id: string, tags: string[], m: Record<string, unknown> = {}, path = `vault/messages/email/${id}`) =>
  fv.put({ id, path, content: "body", tags, links: [], createdAt: at(1), metadata: { subject: `S ${id}`, ...m } });
const verdict = (by: string, confidence: number, day: number, review = false) => ({ scope_by: by, scope_confidence: confidence, scope_classifier: "c/1", scope_at: at(day), scope_review: review });
const call = (method: string, path: string, body?: unknown, headers: Record<string, string> = deviceAuth()) =>
  app.request(`/api/label-review${path}`, { method, headers: { ...headers, "content-type": "application/json" }, ...(method === "GET" ? {} : { body: JSON.stringify(body ?? {}) }) });
const list = async (q: Record<string, unknown> = {}): Promise<Listing> => {
  const r = await call("POST", "/sets/scope/list", { view: "check", ...q });
  assert.equal(r.status, 200);
  return (await r.json()) as Listing;
};
const ids = (l: Listing) => l.items.map((i) => i.id);
const decide = async (items: Array<[string, string[]]>, label: string | null): Promise<Outcome> => {
  const r = await call("POST", "/sets/scope/decide", { items: items.map(([id, seen]) => ({ id, seen })), label });
  assert.equal(r.status, 200);
  return (await r.json()) as Outcome;
};
const undo = async (...x: string[]) => (await (await call("POST", "/sets/scope/undo", { ids: x })).json()) as Outcome;
const note = (id: string) => fv.notes.get(id)!;

beforeEach(async () => {
  resetDb(); resetTreeForTests(); resetPagesForTests(); resetLabelReviewForTests();
  fv = installFakeVault();
  put("sure", ["email", P], { ...verdict("fail-safe", 0.95, 3, true), from: "Ada <ada@buoy.test>" });
  put("unsure", ["email", P], verdict("fail-safe", 0.55, 4, true));
  put("rule", ["email", P], verdict("rule", 1, 5));
  put("ok", ["meeting", W], verdict("model+rule", 0.9, 6), "vault/meetings/ok");
  put("both", [W, P], {}, "vault/meetings/both");
  put("mine", [W], { ...verdict("person", 1, 7) }, "vault/meetings/mine");
  put("new", ["email"]);
  put("binned", ["email", P, "prism-trashed"], { ...verdict("fail-safe", 0.9, 2, true), prism_trashed_at: at(9) });
  assert.equal((await call("POST", "/sets", SET)).status, 201);
});
afterEach(() => { fv.restore(); resetTreeForTests(); });

test("the queues: what to check, the newest verdicts, a person's own, and what has no label", async () => {
  const l = await list();
  assert.deepEqual(ids(l), ["both", "sure", "unsure"], "a contradiction first, then the surest");
  assert.deepEqual(l.counts, { check: 3, recent: 5, person: 1, none: 1 });
  assert.deepEqual(ids(await list({ sort: "unsure" })), ["both", "unsure", "sure"]);
  assert.deepEqual(ids(await list({ sort: "new" })), ["unsure", "sure", "both"]);
  assert.deepEqual(ids(await list({ view: "recent" })), ["ok", "rule", "unsure", "sure", "both"]);
  assert.deepEqual(ids(await list({ view: "person" })), ["mine"]);
  assert.deepEqual(ids(await list({ view: "none" })), ["new"]);
});

test("narrowing by folder, label and words, the sender included", async () => {
  const l = await list();
  assert.deepEqual(l.folders, [{ folder: "vault/messages", count: 2 }, { folder: "vault/meetings", count: 1 }]);
  assert.deepEqual(ids(await list({ folder: "vault/meetings" })), ["both"]);
  assert.deepEqual(ids(await list({ q: "BUOY s" })), ["sure"]);
  assert.deepEqual(ids(await list({ view: "recent", label: W })), ["ok", "both"]);
  assert.equal((await call("POST", "/sets/scope/list", { view: "check", label: "email" })).status, 400);
});

test("one tap changes the label in one write, marks it as a person's, and leaves the rest of the note", async () => {
  const { rows, skipped } = await decide([["sure", [P]]], W);
  assert.deepEqual(skipped, []);
  assert.deepEqual(rows[0]!.labels, [W]);
  const n = note("sure");
  assert.deepEqual([...n.tags!].sort(), ["email", W]);
  assert.equal(n.content, "body");
  const { scope_at, ...m } = n.metadata!;
  assert.ok(String(scope_at) > at(7));
  assert.deepEqual(m, { subject: "S sure", from: "Ada <ada@buoy.test>", scope_by: "person", scope_confidence: 1, scope_classifier: "c/1", scope_review: false });
  const l = await list();
  assert.deepEqual(ids(l), ["both", "unsure"], "it left the queue without reading the vault again");
  assert.deepEqual(l.counts, { check: 2, recent: 4, person: 2, none: 1 });
});

test("undo puts back exactly what was there, also for a note that had no label", async () => {
  const before = structuredClone([note("sure").metadata, note("sure").tags]);
  await decide([["sure", [P]]], W);
  await decide([["new", []]], W);
  assert.deepEqual(ids(await list({ view: "none" })), []);
  const { rows, skipped } = await undo("sure", "new");
  assert.deepEqual([rows.length, skipped.length], [2, 0]);
  assert.deepEqual([note("sure").metadata, [...note("sure").tags!].sort()], [before[0], [...before[1] as string[]].sort()]);
  assert.deepEqual(note("new").tags, ["email"]);
  assert.deepEqual(Object.keys(note("new").metadata!), ["subject"]);
  assert.deepEqual(ids(await list({ view: "none" })), ["new"], "listed once");
  assert.deepEqual((await undo("sure")).skipped, [{ id: "sure", why: "gone" }], "only once");
});

test("undo leaves a note alone that was labelled again since", async () => {
  await decide([["sure", [P]]], W);
  note("sure").metadata!.scope_at = at(20);
  assert.deepEqual((await undo("sure")).skipped, [{ id: "sure", why: "changed" }]);
  assert.ok(note("sure").tags!.includes(W));
});

test("confirming keeps every label; a contradiction has to be decided", async () => {
  const { rows, skipped } = await decide([["sure", [P]], ["rule", [P]], ["both", [W, P]]], null);
  assert.deepEqual(rows.map((r: LabelRow) => [r.id, r.labels[0], r.by]).sort(), [["rule", P, "person"], ["sure", P, "person"]]);
  assert.deepEqual(skipped, [{ id: "both", why: "changed" }]);
  assert.deepEqual((await decide([["both", [W, P]]], P)).rows[0]!.labels, [P]);
  assert.ok(!note("both").tags!.includes(W));
});

test("a fixed rule's verdict moves one note at a time, never in bulk", async () => {
  const bulk = await decide([["sure", [P]], ["rule", [P]]], W);
  assert.deepEqual(bulk.rows.map((r) => r.id), ["sure"]);
  assert.deepEqual(bulk.skipped, [{ id: "rule", why: "rule" }]);
  assert.ok(note("rule").tags!.includes(P));
  assert.deepEqual((await decide([["rule", [P]]], W)).rows[0]!.labels, [W]);
});

test("a note that is not what the person saw is left alone", async () => {
  await list();
  note("sure").tags = ["email", W];
  assert.deepEqual((await decide([["sure", [P]]], P)).skipped, [{ id: "sure", why: "changed" }]);
  fv.conflictOnNextWrite = true;
  assert.deepEqual((await decide([["unsure", [P]]], W)).skipped, [{ id: "unsure", why: "changed" }]);
  assert.ok(note("unsure").tags!.includes(P));
  assert.deepEqual((await decide([["binned", [P]], ["nowhere", [P]]], W)).skipped.map((s) => s.why), ["gone", "gone"]);
});

test("fifty at once and no more, each once", async () => {
  const many = Array.from({ length: 51 }, (_, i) => ({ id: `x${i}`, seen: [P] }));
  assert.equal((await call("POST", "/sets/scope/decide", { items: many, label: W })).status, 400);
  assert.equal((await call("POST", "/sets/scope/decide", { items: [many[0], many[0]], label: W })).status, 400);
  assert.equal((await call("POST", "/sets/scope/decide", { items: [many[0]], label: "email" })).status, 400);
  assert.equal((await call("POST", "/sets/scope/decide", { items: [many[0]] })).status, 400, "no label is not “right as it is”");
});

test("only the owner in person: not a guest, not an agent, not another site", async () => {
  const paths: Array<[string, unknown]> = [["/sets/scope/list", { view: "check" }], ["/sets/scope/decide", { items: [{ id: "sure", seen: [P] }], label: W }], ["/sets/scope/undo", { ids: ["sure"] }], ["/sets", SET]];
  const guest = { cookie: sessionCookie(makeSession("x@test.local")) };
  for (const [p, b] of paths) {
    assert.equal((await call("POST", p, b, guest)).status, 403, p);
    assert.equal((await call("POST", p, b, { ...deviceAuth(), "x-prism-action-origin": "agent" })).status, 403, p);
    assert.equal((await call("POST", p, b, {})).status, 403, p);
  }
  assert.equal((await call("GET", "/status", undefined, guest)).status, 403);
  assert.ok(note("sure").tags!.includes(P));
});

test("sets are the owner's own: any tags, checked, changed and removed without touching a note", async () => {
  const s = (await (await call("GET", "/status")).json()) as { sets: Array<{ id: string }>; suggestions: unknown[] };
  assert.deepEqual([s.sets.map((x) => x.id), s.suggestions], [["scope"], []]);
  const own = { name: "Mood", prefix: "mood", labels: [{ tag: "#calm", name: "Calm" }, { tag: "loud", name: "Loud" }] };
  const { id } = (await (await call("POST", "/sets", own)).json()) as { id: string };
  assert.equal((await call("PUT", `/sets/${id}`, { ...own, name: "Tone" })).status, 200);
  assert.equal((await call("DELETE", `/sets/${id}`)).status, 200);
  const before = structuredClone([...fv.notes.values()]);
  assert.equal((await call("DELETE", "/sets/scope")).status, 200);
  assert.deepEqual([...fv.notes.values()], before);
  fv.tags = [{ name: W, count: 1 }];
  assert.deepEqual(((await (await call("GET", "/status")).json()) as typeof s).suggestions, [], "not offered without its tags");
  fv.tags = [{ name: W, count: 1 }, { name: P, count: 1 }];
  const offered = async () => ((await (await call("GET", "/status")).json()) as typeof s).suggestions;
  assert.deepEqual(await offered(), [], "looked up once, then kept for a while");
  resetLabelReviewForTests();
  assert.deepEqual(await offered(), [SET]);
  for (const wrong of [{ ...own, name: "" }, { ...own, labels: own.labels.slice(1) }, { ...own, labels: [own.labels[0], own.labels[0]] }, { ...own, labels: [{ tag: "person", name: "P" }, own.labels[1]] },
    { ...own, labels: [{ tag: "prism-trashed", name: "P" }, own.labels[1]] }, { ...own, prefix: "prism_x" }, { ...own, prefix: "A b" }, null]) assert.equal(typeof parseSet(wrong as never), "string");
});

test("a vault that does not answer is an error, not an empty queue", async () => {
  const vault = globalThis.fetch;
  globalThis.fetch = (async () => new Response("down", { status: 503 })) as typeof fetch;
  try { assert.equal((await call("POST", "/sets/scope/list", { view: "check", fresh: true })).status, 502); } finally { globalThis.fetch = vault; }
  assert.deepEqual(ids(await list()), ["both", "sure", "unsure"], "and it recovers by itself");
});

test("a set is found by what a classifier left, whatever it is called", async () => {
  resetLabelReviewForTests();
  const entry = resolveVaultEntry();
  put("m1", ["mood-calm"], { mood_by: "anything/1" });
  put("m2", ["mood-loud"]);
  put("c1", ["client-north"]); put("c2", ["client-south"]);
  fv.tags = [{ name: "client-north", count: 90 }, { name: "client-south", count: 80 }, { name: "mood-loud", count: 7 }, { name: "mood-calm", count: 9 }, { name: "single-one", count: 5 }];
  assert.deepEqual(await foundSets(entry), [{ id: "mood", prefix: "mood", name: "Calm or loud", labels: [{ tag: "mood-calm", name: "Calm" }, { tag: "mood-loud", name: "Loud" }] }], "tags that only look alike are no label set");
});

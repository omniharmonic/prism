/**
 * Vault clean-up (src/cleanup.ts, routes/cleanup.ts): what a rule may and may not take, that
 * nothing happens before the owner looked, switched on and started, and that only its own
 * ledger is ever deleted. Through the real app and the fake vault.
 */
import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { createApp } from "../src/app";
import { db } from "../src/db";
import { LOCK_KEY, TRASH_META, TRASH_TAG } from "@prism/core/pages";
import { resetTreeForTests } from "../src/tree";
import { resetPagesForTests } from "../src/pages";
import { activeRun, cleanupDue, findMatches, keepReason, loadProtections, matchNotes, parseRule, purgeCleaned, runCleanupNightly, startCleanup, CleanupBusy } from "../src/cleanup";
import { resetCleanupRoutesForTests } from "../src/routes/cleanup";
import * as store from "../src/cleanup-store";
import { resolveVaultEntry } from "../src/db";
import type { Note } from "../src/parachute";
import { resetLabelReviewForTests } from "../src/label-review";
import { deviceAuth, grantUser, installFakeVault, makeSession, resetDb, sessionCookie, type FakeVault } from "./helpers";

let fv: FakeVault;
const app = createApp();
const DAY = 86_400_000;
const ago = (days: number) => new Date(Date.now() - days * DAY).toISOString();
const J = { "content-type": "application/json" };
const mail = (id: string, days: number, over: Record<string, unknown> = {}, tags = ["email", "low", "triaged"]) =>
  fv.put({ id, path: `vault/messages/email/${id}`, content: "body", tags, createdAt: ago(days), links: [], metadata: { subject: `S ${id}`, lastMessageAt: Date.parse(ago(days)), threadId: `t-${id}`, messageId: `<${id}@x>`, ...over } });
const receipt = (id: string, days: number, over: Record<string, unknown> = {}) =>
  fv.put({ id, path: `vault/agent/dispatches/2026-01-01/${id}`, content: "r", tags: ["agent-dispatch", "agent-output"], createdAt: ago(days), links: [], metadata: { status: "completed", completedAt: ago(days), ...over } });

beforeEach(() => {
  resetDb(); resetTreeForTests(); resetPagesForTests(); store.resetCleanupStoreForTests(); resetCleanupRoutesForTests();
  db.exec("DELETE FROM comment_participants; DELETE FROM federated_notes;");
  fv = installFakeVault();
});
afterEach(() => { fv.restore(); resetTreeForTests(); });

const defOf = (id: string, over: Partial<store.RuleDef> = {}): store.RuleDef => { const { id: _, ...d } = store.SUGGESTED.find((s) => s.id === id)!; return { ...d, ...over }; };
const low = defOf("email-low");
const jobs = defOf("job-receipts");
const def = (tags: string[], days: number, over: Partial<store.RuleDef> = {}) => parseRule({ tags, days, ...over }) as store.RuleDef;
const asRule = (d: store.RuleDef, id = "email-low"): store.CleanupRule => ({ ...d, id, enabled: true, startedAt: null });
const entry = () => resolveVaultEntry();
const ids = async (rule = low) => (await findMatches(entry(), rule)).items.map((i) => i.id);
const call = (method: string, path: string, body?: unknown, headers: Record<string, string> = deviceAuth()) =>
  app.request(`/api/cleanup${path}`, { method, headers: { ...headers, ...(body === undefined && method === "GET" ? {} : J) }, ...(method === "GET" ? {} : { body: JSON.stringify(body ?? {}) }) });
const settle = async () => { while (activeRun()) await new Promise((r) => setTimeout(r, 5)); await new Promise((r) => setTimeout(r, 0)); };
const preview = (d: store.RuleDef, h?: Record<string, string>) => call("POST", "/preview", d, h);
/** Look, then save the rule turned on: made the first time, changed after. */
const turnOn = async (id: string, over: Partial<store.RuleDef> = {}) => {
  const d = defOf(id, over);
  assert.equal((await preview(d)).status, 200);
  const res = store.ruleById("primary", id) ? await call("PUT", `/rules/${id}`, { ...d, enabled: true }) : await call("POST", "/rules", { ...d, id, enabled: true });
  assert.ok(res.ok, String(res.status));
};

test("a rule takes only its own old notes, oldest first", async () => {
  mail("old", 40); mail("older", 60); mail("new", 5);
  mail("info", 100, {}, ["email", "informational", "triaged"]);
  mail("both", 100, {}, ["email", "informational", "low"]);
  fv.put({ id: "page", path: "vault/Notes/low", tags: ["low"], createdAt: ago(900), links: [], metadata: { lastMessageAt: 1 } });
  receipt("r-old", 8); receipt("r-new", 2);
  assert.deepEqual(await ids(), ["older", "old"]);
  assert.deepEqual(await ids(jobs), ["r-old"]);
  assert.deepEqual((await ids(defOf("email-informational"))).sort(), ["both", "info"]);
});

test("mail imported late is not old, and a note without a date is kept", async () => {
  mail("late", 400);
  fv.notes.get("late")!.createdAt = ago(3);
  mail("nodate", 400, { lastMessageAt: null, date: "" });
  const m = await findMatches(entry(), low);
  assert.equal(m.count, 0);
  assert.deepEqual(m.kept, { "no-date": 1 });
});

test("what anyone cared about is kept, each for its own reason", async () => {
  mail("ok", 40);
  for (const id of ["linked", "fav", "shared", "edited", "commented", "replied", "taken-back"]) mail(id, 40);
  mail("urgent", 40, {}, ["email", "low", "urgent"]);
  mail("projtag", 40, {}, ["email", "low", "regen-hub"]);
  mail("proj", 40, { projects: ["[[vault/projects/x/PROJECT]]"] });
  fv.notes.get("linked")!.links = [{ sourceId: "meeting", targetId: "linked", relationship: "mentions" }];
  fv.notes.get("ok")!.links = [{ sourceId: "ok", targetId: "person", relationship: "email-from" }]; // its own link out
  db.prepare("INSERT INTO page_preferences (email, vault_id, data, revision, updated_at) VALUES ('a@b.c', 'primary', ?, 1, 1)").run(JSON.stringify({ favorites: ["fav"] }));
  grantUser("x@test.local", "note", "shared", "view");
  db.prepare("INSERT INTO collab_docs (vault_id, name, state, updated_at) VALUES ('primary', 'edited', x'00', 1)").run();
  db.prepare("INSERT INTO comment_participants (vault_id, note_id, thread_id, email) VALUES ('primary', 'commented', 't', 'a@b.c')").run();
  db.prepare("INSERT INTO comms_email_messages (conversation_id, note_id, message_id, sent_at, meta_json) VALUES ('c', 'replied', 'm', 'x', '{}')").run();
  db.prepare("INSERT INTO comms_email_sent (conversation_id, event_id, sent_at, json) VALUES ('c', 'e', 'x', '{}')").run();
  db.prepare("INSERT INTO cleanup_kept (vault_id, note_id, kept_at) VALUES ('primary', 'taken-back', 1)").run();
  const m = await findMatches(entry(), low);
  assert.deepEqual(m.items.map((i) => i.id), ["ok"]);
  assert.deepEqual(m.kept, { linked: 1, favourite: 1, shared: 1, edited: 1, commented: 1, replied: 1, kept: 1, tags: 2, project: 1 });
});

test("shared with its sub-pages, or under such a page, or in a shared space: kept", async () => {
  mail("page-shared", 40); mail("in-space", 40); mail("ok", 40);
  mail("child", 40); fv.notes.get("child")!.path = "vault/messages/email/parent/child";
  mail("parent", 1);
  grantUser("x@test.local", "page", "page-shared", "view");
  grantUser("x@test.local", "page", "parent", "view");
  grantUser("x@test.local", "page", "deleted-long-ago", "view");
  db.prepare("INSERT INTO federated_notes (space_note_key, space_id, local_id, kind, created_at) VALUES ('k', 's', 'in-space', 'document', 1)").run();
  const m = await findMatches(entry(), low);
  assert.deepEqual(m.items.map((i) => i.id), ["ok"]);
  assert.deepEqual(m.kept, { shared: 3 });
  fv.failReads = true;
  await assert.rejects(findMatches(entry(), low), "what is shared cannot be read: no answer, not a guess");
});

test("a conversation with one important message stays whole", async () => {
  mail("a", 60, { threadId: "T" }); mail("b", 50, { threadId: "T" }, ["email", "action-required"]);
  mail("c", 60, { threadId: "U" }); mail("d", 50, { threadId: "U" });
  const m = await findMatches(entry(), low);
  assert.deepEqual(m.items.map((i) => i.id), ["c", "d"]);
  assert.deepEqual(m.kept, { thread: 1 });
});

test("a classifier's label does not protect a note, whatever it is called; any other tag does", async () => {
  resetLabelReviewForTests();
  mail("sorted", 60, { mood_by: "anything/1" }, ["email", "low", "triaged", "mood-calm"]);
  mail("client", 60, {}, ["email", "low", "triaged", "client-north"]);
  fv.tags = [{ name: "mood-calm", count: 1 }, { name: "mood-loud", count: 1 }, { name: "client-north", count: 1 }, { name: "client-south", count: 1 }];
  try {
    const m = await findMatches(entry(), low);
    assert.deepEqual([m.items.map((i) => i.id), m.otherTags], [["sorted"], { "client-north": 1 }]);
  } finally { resetLabelReviewForTests(); }
});

test("failed receipts stay 90 days; links that were not read mean keep", async () => {
  receipt("f1", 30, { status: "failed" }); receipt("f2", 91, { status: "failed" }); receipt("nolinks", 30);
  const all = [...fv.notes.values()].map((n) => structuredClone(n)) as unknown as Note[];
  delete all.find((n) => n.id === "nolinks")!.links;
  const m = matchNotes(jobs, { notes: all, threads: new Set() }, await loadProtections(entry()), Date.now());
  assert.deepEqual(m.items.map((i) => i.id), ["f2"]);
  assert.deepEqual(m.kept, { "failed-recent": 1, linked: 1 });
  assert.equal(keepReason(jobs, all.find((n) => n.id === "f2")!, await loadProtections(entry()), Date.now()), null);
});

test("off by default: nothing is due and a night changes nothing", async () => {
  mail("old", 400); receipt("r", 400);
  const night = new Date(2026, 11, 22, 23, 0);
  assert.equal(cleanupDue(night), false);
  await runCleanupNightly();
  assert.equal(fv.calls.filter((c) => c.method !== "GET").length, 0);
  const s = await (await call("GET", "/status")).json() as { rules: unknown[]; suggestions: Array<{ id: string }> };
  assert.deepEqual([s.rules.length, s.suggestions.map((x) => x.id)], [0, ["job-receipts", "email-low", "email-informational"]]);
});

test("look, switch on, start by hand; only then the nights take over", async () => {
  mail("old", 40);
  assert.equal((await call("POST", "/rules", { ...low, enabled: true })).status, 409, "not looked at");
  const seen = await (await preview(low)).json() as { count: number; items: Array<{ title: string }> };
  assert.equal(seen.count, 1);
  assert.equal(seen.items[0]!.title, "S old");
  assert.equal((await call("POST", "/rules", { ...low, enabled: true, days: 20 })).status, 409, "another age was looked at");
  assert.equal((await call("POST", "/rules", { ...low, enabled: true, okTags: [...low.okTags, "urgent"] })).status, 409, "so was another choice of tags");
  const { id } = await (await call("POST", "/rules", { ...low, enabled: false })).json() as { id: string };
  assert.equal((await call("POST", `/rules/${id}/run`)).status, 409, "off");
  assert.equal((await call("PUT", `/rules/${id}`, { ...low, enabled: true })).status, 200);
  const night = new Date(2026, 11, 22, 23, 0);
  assert.equal(cleanupDue(night), false, "not before the first run by hand");
  await runCleanupNightly();
  assert.ok(!fv.notes.get("old")!.tags!.includes(TRASH_TAG));
  assert.equal((await call("POST", `/rules/${id}/run`)).status, 202);
  await settle();
  const n = fv.notes.get("old")!;
  assert.ok(n.tags!.includes(TRASH_TAG));
  assert.equal(n.metadata![TRASH_META.path], "vault/messages/email/old");
  assert.equal(n.content, "body");
  db.exec("DELETE FROM settings");
  assert.equal(cleanupDue(night), true);
  assert.equal(cleanupDue(new Date(2026, 11, 22, 3, 0)), false, "not during vault maintenance");
  mail("next", 40);
  await runCleanupNightly(night.getTime());
  assert.ok(fv.notes.get("next")!.tags!.includes(TRASH_TAG));
  assert.equal(cleanupDue(new Date(night.getTime() + 3_600_000)), false, "once a night");
  // Another name is not another decision; anything else is.
  assert.equal((await call("PUT", `/rules/${id}`, { ...low, name: "Newsletters", enabled: true })).status, 200);
  assert.equal(cleanupDue(new Date(night.getTime() + DAY)), true);
  assert.equal((await call("PUT", `/rules/${id}`, { ...low, folder: null, enabled: true })).status, 409);
  await preview({ ...low, folder: null });
  assert.equal((await call("PUT", `/rules/${id}`, { ...low, folder: null, enabled: true })).status, 200);
  assert.equal(cleanupDue(new Date(night.getTime() + DAY)), false, "changed: by hand again");
  // Off: the review is forgotten too.
  assert.equal((await call("PUT", `/rules/${id}`, { ...low, folder: null, enabled: false })).status, 200);
  assert.equal((await call("PUT", `/rules/${id}`, { ...low, folder: null, enabled: true })).status, 409);
});

test("any tag at any age: one of several, all of several, in a folder or anywhere", async () => {
  const note = (id: string, days: number, tags: string[], over: Record<string, unknown> = {}) => fv.put({ id, path: `Notes/${id}`, tags, createdAt: ago(days), links: [], metadata: {}, ...over });
  note("alert", 10, ["alert"]); note("sense", 10, ["agent-sense"]); note("both", 12, ["alert", "agent-sense"]); note("young", 1, ["alert"]);
  note("elsewhere", 10, ["alert"], { path: "Archive/elsewhere" });
  note("plain", 900, []); note("alerts", 900, ["alerts"]);
  assert.deepEqual((await ids(def(["alert", "#agent-sense"], 2))).sort(), ["alert", "both", "elsewhere", "sense"]);
  assert.deepEqual(await ids(def(["alert", "agent-sense"], 2, { match: "all" })), ["both"]);
  assert.deepEqual(await ids(def(["alert"], 2, { folder: "/Archive" })), ["elsewhere"]);
  // On its own, a rule for one tag leaves a note that has another, and says which tag did it.
  const m = await findMatches(entry(), def(["alert"], 2));
  assert.deepEqual([m.kept, m.otherTags], [{ tags: 1 }, { "agent-sense": 1 }]);
  assert.deepEqual((await ids(def(["alert"], 2, { okTags: ["agent-sense"] }))).sort(), ["alert", "both", "elsewhere"]);
});

test("two rules keep their own tags, ages and Trash", async () => {
  fv.put({ id: "a", path: "N/a", tags: ["alert"], createdAt: ago(5), links: [], metadata: {} });
  fv.put({ id: "d", path: "N/d", tags: ["tweet-draft"], createdAt: ago(5), links: [], metadata: {} });
  fv.put({ id: "d2", path: "N/d2", tags: ["tweet-draft"], createdAt: ago(50), links: [], metadata: {} });
  const made: string[] = [];
  for (const d of [def(["alert"], 3), def(["tweet-draft"], 30, { name: "Old drafts" })]) {
    await preview(d);
    made.push((await (await call("POST", "/rules", { ...d, enabled: true })).json() as { id: string }).id);
    await call("POST", `/rules/${made.at(-1)}/run`); await settle();
  }
  const s = await (await call("GET", "/status")).json() as { rules: Array<{ name: string; inTrash: number; days: number; started: boolean }> };
  assert.deepEqual(s.rules.map((r) => [r.name, r.days, r.inTrash, r.started]), [["alert", 3, 1, true], ["Old drafts", 30, 1, true]]);
  assert.ok(!fv.notes.get("d")!.tags!.includes(TRASH_TAG));
  assert.equal((await call("DELETE", `/rules/${made[0]}`)).status, 409, "its Trash would be out of reach");
  await call("POST", "/restore", { rule: made[0] }); await settle();
  assert.equal((await call("DELETE", `/rules/${made[0]}`)).status, 200);
  assert.deepEqual(store.rules("primary").map((r) => r.id), [made[1]]);
});

test("always kept, whatever the rule: open tasks, pages with sub-pages, new mail; linked and project notes by choice", async () => {
  const note = (id: string, tags: string[], over: Record<string, unknown> = {}) => fv.put({ id, path: `N/${id}`, tags, createdAt: ago(100), links: [], metadata: {}, ...over });
  note("done", ["task"], { metadata: { status: "completed", deadline: "no-deadline" } }); note("open", ["task"], { metadata: { status: "waiting" } }); note("nostatus", ["task"]);
  note("due-later", ["task"], { metadata: { status: "completed", deadline: new Date(Date.now() + 9 * DAY).toISOString() } });
  assert.deepEqual(await ids(def(["task"], 30)), ["done"]);
  note("locked", ["x"], { metadata: { [LOCK_KEY]: true } });
  note("row", ["x"], { path: "DB/Templates/row" }); note("page", ["x"]); note("child", ["y"], { path: "N/page/child" });
  mail("m", 10, {}, ["email", "x"]);
  note("linked", ["x"], { links: [{ sourceId: "o", targetId: "linked", relationship: "mentions" }] }); note("proj", ["x"], { metadata: { projects: ["[[p]]"] } });
  resetTreeForTests(); // the fake vault announces nothing: read its pages again
  const m = await findMatches(entry(), def(["x"], 5, { okTags: ["email"] }));
  assert.deepEqual([m.count, m.kept], [0, { locked: 1, template: 1, subpages: 1, "recent-mail": 1, linked: 1, project: 1 }]);
  assert.deepEqual((await ids(def(["x"], 5, { keepLinked: false, keepProject: false }))).sort(), ["linked", "proj"]);
});

test("what a rule may say", async () => {
  const bad = async (b: Record<string, unknown>) => assert.equal((await call("POST", "/rules", b)).status, 400, JSON.stringify(b));
  for (const b of [{}, { tags: [], days: 5 }, { tags: ["a"] }, { tags: ["a"], days: 0 }, { tags: ["a"], days: 1.5 }, { tags: ["a"], days: 99999 }, { tags: "a", days: 5 }, { tags: ["prism-trashed"], days: 5 }, { tags: ["agent-skill"], days: 5 }, { tags: ["governance-policy"], days: 5 }, { tags: ["dashboard"], days: 5 }, { tags: ["message-thread"], days: 5 }, { tags: ["a"], okTags: ["template"], days: 5 }, { tags: ["a"], days: 5, folder: 3 }]) await bad(b);
  assert.deepEqual(parseRule({ tags: [" #a ", "a", "b"], days: 5, folder: " /N/x/ ", okTags: ["b", "c"] }), { name: "a, b", tags: ["a", "b"], match: "any", folder: "N/x/", days: 5, okTags: ["c"], keepLinked: true, keepProject: true });
  fv.tags.push(...([{ name: "a", count: 2 }, { name: "prism-trashed", count: 9 }, { name: "b", count: 5 }] as never[]));
  const t = await (await call("GET", "/tags")).json() as { tags: Array<{ tag: string }> };
  assert.deepEqual(t.tags.map((x) => x.tag), ["b", "a"]);
});

test("rules from the first version stay on, with their age, Trash and nights", async () => {
  db.prepare("INSERT INTO cleanup_rules (vault_id, rule_id, enabled, days, reviewed_days, started_at, updated_at) VALUES ('primary', 'email-low', 1, 45, 45, 1000, 1)").run();
  store.putLedger({ vault_id: "primary", note_id: "n", rule_id: "email-low", run_id: "r", path: "p", trashed_at: ago(1) });
  mail("undated", 90, { lastMessageAt: undefined }); // kept before, so still kept
  store.adoptFirstRules(); store.adoptFirstRules();
  const first = () => (db.prepare("SELECT enabled FROM cleanup_rules WHERE rule_id = 'email-low'").get() as { enabled: number }).enabled;
  assert.equal(first(), 0, "the first version, if it comes back, cleans nothing");
  assert.deepEqual(store.rules("primary"), [{ ...low, days: 45, id: "email-low", enabled: true, startedAt: 1000 }]);
  const s = await (await call("GET", "/status")).json() as { rules: Array<{ inTrash: number; started: boolean }>; suggestions: unknown[] };
  assert.deepEqual([s.rules[0]!.inTrash, s.rules[0]!.started, s.suggestions.length], [1, true, 2]);
  mail("old", 50); mail("m40", 40);
  await runCleanupNightly();
  assert.ok(fv.notes.get("old")!.tags!.includes(TRASH_TAG) && !fv.notes.get("m40")!.tags!.includes(TRASH_TAG) && !fv.notes.get("undated")!.tags!.includes(TRASH_TAG));
  // Removed here, it stays removed; turned on again over there, that is the newest decision.
  store.deleteRule("primary", "email-low"); db.exec("DELETE FROM cleanup_ledger"); store.adoptFirstRules();
  assert.equal(store.rules("primary").length, 0);
  db.exec("UPDATE cleanup_rules SET enabled = 1, days = 90, started_at = NULL"); store.adoptFirstRules();
  assert.deepEqual(store.rules("primary").map((r) => [r.days, r.startedAt]), [[90, null]]);
  // A Prism app that knows only the first version is told to update instead of being sent rules it cannot show.
  assert.equal((await call("GET", "")).status, 410);
});

test("only the owner in person: others and agents are refused", async () => {
  mail("old", 40);
  await turnOn("email-low");
  const agent = { ...deviceAuth(), "x-prism-action-origin": "agent" };
  const other = { cookie: sessionCookie(makeSession("ed@test.local")) };
  for (const h of [{}, other, agent] as Array<Record<string, string>>)
    for (const [m, p, b] of [["PUT", "/rules/email-low", { ...low, enabled: true }], ["POST", "/rules", { ...low, enabled: false }], ["DELETE", "/rules/email-low", {}], ["POST", "/preview", low], ["POST", "/rules/email-low/run", {}], ["POST", "/restore", { rule: "email-low" }], ["POST", "/stop", {}]] as const)
      assert.equal((await call(m, p, b, h)).status, 403, `${m} ${p}`);
  for (const p of ["/status", "/tags", "/rules/email-low/trash"]) assert.equal((await call("GET", p, undefined, other)).status, 403, p);
  assert.ok(!fv.notes.get("old")!.tags!.includes(TRASH_TAG));
});

test("a note that changes meanwhile is left alone; a second run is refused while one is going", async () => {
  mail("a", 40);
  fv.conflictOnNextWrite = true;
  const { run, finished } = startCleanup(entry(), asRule(low));
  assert.throws(() => startCleanup(entry(), asRule(low)), CleanupBusy);
  await finished;
  assert.deepEqual([run.done, run.failed, run.state], [0, 1, "done"]);
  assert.equal(store.ledgerRows("primary").length, 0);
  assert.ok(!fv.notes.get("a")!.tags!.includes(TRASH_TAG));
});

test("a failing vault stops the run", async () => {
  for (let i = 0; i < 30; i++) mail(`m${i}`, 40);
  const real = globalThis.fetch;
  globalThis.fetch = (async (u: string, init?: RequestInit) => (init?.method === "PATCH" ? new Response("down", { status: 500 }) : real(u, init))) as typeof fetch;
  const { run, finished } = startCleanup(entry(), asRule(low));
  await finished;
  globalThis.fetch = real;
  assert.equal(run.state, "failed");
  assert.equal(run.failed, 10);
});

test("restore puts a note back for good; the page Trash does not list cleaned notes", async () => {
  mail("a", 40); mail("b", 40);
  await turnOn("email-low");
  await call("POST", "/rules/email-low/run"); await settle();
  const trash = await (await app.request("/api/trash", { headers: deviceAuth() })).json() as { items: unknown[]; untracked?: unknown[] };
  assert.deepEqual([trash.items.length, trash.untracked?.length], [0, 0]);
  const listed = await (await call("GET", "/rules/email-low/trash")).json() as { count: number };
  assert.equal(listed.count, 2);
  assert.equal((await call("POST", "/restore", { noteId: "a" })).status, 200);
  const a = fv.notes.get("a")!;
  assert.deepEqual([...a.tags!].sort(), ["email", "low", "triaged"]);
  assert.equal(a.metadata![TRASH_META.at] ?? null, null);
  assert.deepEqual(await ids(), [], "never picked again");
  assert.equal((await call("POST", "/restore", { rule: "email-low" })).status, 200, "one note left: answered when it is back");
  assert.ok(!fv.notes.get("b")!.tags!.includes(TRASH_TAG));
  assert.equal((await call("POST", "/restore", { noteId: "page" })).status, 404);
});

test("deleted for good only after 30 days, only while on, only what clean-up moved and nothing links to", async () => {
  for (const id of ["gone", "linked", "restamped"]) mail(id, 40);
  await turnOn("email-low");
  await call("POST", "/rules/email-low/run"); await settle();
  // Trashed by a person, not by clean-up: never touched here.
  fv.put({ id: "mine", path: "vault/messages/email/mine", tags: ["email", "low", TRASH_TAG], createdAt: ago(400), links: [], metadata: { [TRASH_META.at]: ago(400) } });
  const later = Date.now() + 31 * DAY;
  assert.equal((await purgeCleaned(entry(), Date.now() + 29 * DAY)).deleted, 0);
  await call("PUT", "/rules/email-low", { ...low, enabled: false });
  assert.equal((await purgeCleaned(entry(), later)).deleted, 0, "off stops deleting too");
  await turnOn("email-low");
  assert.equal((await purgeCleaned(entry(), later)).deleted, 0, "on again is a new decision: by hand first");
  await call("POST", "/rules/email-low/run"); await settle(); await new Promise((r) => setTimeout(r, 5));
  fv.notes.get("linked")!.links = [{ sourceId: "x", targetId: "linked", relationship: "mentions" }];
  fv.notes.get("restamped")!.metadata![TRASH_META.at] = ago(1);
  assert.deepEqual(await purgeCleaned(entry(), later), { deleted: 1, held: 1, failed: 0 });
  assert.deepEqual([...fv.notes.keys()].sort(), ["linked", "mine", "restamped"]);
  assert.equal(store.wasDeletedMail("primary", "<gone@x>"), true, "a sync will not bring it back");
  assert.equal(store.wasDeletedMail("primary", "<linked@x>"), false);
  assert.deepEqual(store.ledgerRows("primary").map((r) => r.note_id), ["linked"]);
});

test("a reply that turns the conversation important after the move stops the deletion; held notes do not use the budget", async () => {
  mail("a-held", 60, { threadId: "T" }); mail("b", 40);
  await turnOn("email-low");
  await call("POST", "/rules/email-low/run"); await settle();
  mail("urgent-now", 1, { threadId: "T" }, ["email", "urgent"]);
  assert.deepEqual(await purgeCleaned(entry(), Date.now() + 31 * DAY, 1), { deleted: 1, held: 1, failed: 0 });
  assert.ok(fv.notes.has("a-held") && !fv.notes.has("b"));
});

test("news on a note in the Trash, a higher age or a changed rule stops the deletion", async () => {
  mail("quiet", 60); mail("news", 60);
  await turnOn("email-low");
  await call("POST", "/rules/email-low/run"); await settle(); await new Promise((r) => setTimeout(r, 5));
  const later = Date.now() + 31 * DAY;
  await turnOn("email-low", { days: 400 });
  assert.equal((await purgeCleaned(entry(), later)).deleted, 0, "changed: nothing goes before the next run by hand");
  await call("POST", "/rules/email-low/run"); await settle(); await new Promise((r) => setTimeout(r, 5));
  assert.deepEqual(await purgeCleaned(entry(), later), { deleted: 0, held: 2, failed: 0 }, "not old enough for the rule as it is now");
  await turnOn("email-low");
  await call("POST", "/rules/email-low/run"); await settle(); await new Promise((r) => setTimeout(r, 5));
  fv.notes.get("news")!.metadata!.lastMessageAt = later - DAY;
  assert.deepEqual(await purgeCleaned(entry(), later), { deleted: 1, held: 1, failed: 0 });
  assert.ok(fv.notes.has("news") && !fv.notes.has("quiet"));
});

test("a first run that was stopped does not hand over to the nights; a new age stops a run", async () => {
  for (let i = 0; i < 40; i++) mail(`m${i}`, 60);
  await turnOn("email-low");
  await preview({ ...low, days: 50 });
  await call("POST", "/rules/email-low/run");
  assert.equal((await call("PUT", "/rules/email-low", { ...low, days: 50, enabled: true })).status, 200);
  await settle();
  assert.equal(store.recentRuns("primary")[0]!.state, "stopped");
  assert.equal(store.ruleById("primary", "email-low")!.startedAt, null);
  assert.equal(cleanupDue(new Date(2026, 11, 22, 23, 0)), false);
  await call("POST", "/rules/email-low/run"); await settle(); await new Promise((r) => setTimeout(r, 5));
  assert.ok(store.ruleById("primary", "email-low")!.startedAt);
});

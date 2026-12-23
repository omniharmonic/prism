/**
 * A note's links from vault 0.7.9 (flat, complete) and from 0.9.1 (grouped, and cut to 5 a
 * group / 5 each way in a list) read the SAME through every Prism client: the server client,
 * the owner's /api/notes proxy, the hygiene client, and so the calendar worker.
 * Answer shapes are copied from both servers (0.9.1: packages/vault/core/src/link-reads.ts).
 */
import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { api } from "../src/routes/api";
import { vaultClient } from "../src/parachute";
import { resetTreeForTests } from "../src/tree";
import { CalendarClient, syncCalendarWindow, ATTENDED_BY, type CalendarVault } from "../src/worker/calendar";
import { flattenLinks, forgetVaultLinks } from "@prism/core/vault-links";
import { VaultApi, type Ctx } from "../../../scripts/vault-hygiene/lib";
import { installFakeVault, resetDb, makeSession, sessionCookie, type FakeVault } from "./helpers";

interface Edge { sourceId: string; targetId: string; relationship: string; via: "direct" | "body" | "field" }
type Dialect = "0.7.9" | "0.9.1";

let fv: FakeVault;
let edges: Edge[];
let dialect: Dialect;
let linkReads: string[];
/** Test hook: runs before a request is answered; a Response replaces the answer. */
let before: ((url: URL) => Response | void) | null;

const triple = (l: { sourceId: string; targetId: string; relationship: string }) => `${l.sourceId} ${l.relationship} ${l.targetId}`;
const sorted = (ls: Array<{ sourceId: string; targetId: string; relationship: string }> | undefined) => (ls ?? []).map(triple).sort();
const link = (sourceId: string, targetId: string, relationship: string, via: Edge["via"] = "direct") => edges.push({ sourceId, targetId, relationship, via });

/** `links` of a note as the dialect answers it. */
function linksValue(id: string, param: string, list: boolean): unknown {
  if (dialect === "0.7.9") {
    if (param !== "true" && param !== "1") return undefined; // parseBool: anything else is false
    const flat = edges.filter((e) => e.sourceId === id || e.targetId === id);
    const once = [...new Map(flat.map((e) => [triple(e), e])).values()];
    return once.map((e) => ({ sourceId: e.sourceId, targetId: e.targetId, relationship: e.relationship, createdAt: "2026-01-01T00:00:00Z", sourceNote: { id: e.sourceId }, targetNote: { id: e.targetId } }));
  }
  const way = (d: "out" | "in") => edges.filter((e) => (d === "out" ? e.sourceId : e.targetId) === id);
  const item = (d: "out" | "in", e: Edge) => {
    const other = d === "out" ? e.targetId : e.sourceId;
    return other.startsWith("https:") ? { href: other } : { id: other, path: `p/${other}` };
  };
  const kind = (e: Edge) => ({ relationship: e.relationship, via: e.via });
  if (param.startsWith("{")) {
    const s = JSON.parse(param) as { direction: "out" | "in"; limit: number; offset?: number };
    assert.ok(s.limit <= 100);
    const all = way(s.direction);
    const from = s.offset ?? 0;
    return { direction: s.direction, items: all.slice(from, from + s.limit).map((e) => ({ ...item(s.direction, e), ...kind(e) })), ...(all.length > from + s.limit ? { next_offset: from + s.limit } : {}) };
  }
  if (list) return { out: way("out").slice(0, 5).map((e) => ({ ...item("out", e), ...kind(e) })), in: way("in").slice(0, 5).map((e) => ({ ...item("in", e), ...kind(e) })) };
  const groups = (d: "out" | "in") => {
    const g = new Map<string, Edge[]>();
    for (const e of way(d)) g.set(`${e.relationship} ${e.via}`, [...(g.get(`${e.relationship} ${e.via}`) ?? []), e]);
    return [...g.values()].map((es) => ({ ...kind(es[0]!), count: Math.min(es.length, 100), ...(es.length > 100 ? { more: true } : {}), items: es.slice(0, 5).map((e) => item(d, e)) }));
  };
  return { out: groups("out"), in: groups("in") };
}

/** The shared fake vault, plus links in the chosen dialect. */
function installLinks() {
  const inner = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    const early = before?.(url);
    if (early) return early;
    const method = (init?.method ?? "GET").toUpperCase();
    const resp = await inner(input, init);
    const at = url.pathname.match(/^\/vault\/default\/api\/notes(\/[^/]+)?$/);
    if (!at || !resp.ok) return resp;
    const param = url.searchParams.get("include_links");
    if (method === "GET") {
      if (param === null) return resp;
      linkReads.push(param);
      const body = await resp.json();
      const lean = url.searchParams.get("include_content") === "false";
      const add = (n: any, list: boolean) => {
        const out = { ...n, links: linksValue(n.id, param, list) };
        if (lean) delete out.content;
        return out;
      };
      return Response.json(Array.isArray(body) ? body.map((n) => add(n, true)) : add(body, false));
    }
    const sent = typeof init?.body === "string" ? JSON.parse(init.body) : {};
    const note = await resp.json();
    const adds = Array.isArray(sent.links) ? sent.links : (sent.links?.add ?? []);
    for (const l of adds) {
      if (!edges.some((e) => e.sourceId === note.id && e.targetId === l.target && e.relationship === l.relationship)) link(note.id, l.target, l.relationship);
    }
    return Response.json(sent.links ? { ...note, links: linksValue(note.id, "true", false) } : note, { status: resp.status });
  }) as typeof fetch;
}

beforeEach(() => {
  resetDb();
  resetTreeForTests();
  forgetVaultLinks();
  fv = installFakeVault();
  edges = [];
  linkReads = [];
  before = null;
  installLinks();
});
afterEach(() => fv.restore());

const hygiene = () => new VaultApi({ fetch: (u: string, i?: RequestInit) => fetch(u, i) } as unknown as Ctx, new URL("http://vault.test"), "default", "t");
const owner = async (path: string) => {
  const r = await api.request(path, { headers: { cookie: sessionCookie(makeSession("owner@test.local")) } });
  assert.equal(r.status, 200, await r.clone().text());
  return r.json() as Promise<any>;
};

/** A meeting with 9 + 2 links out, a self-link, a link out of the vault, and a hub with 250 links in. */
function seed() {
  fv.put({ id: "hub", path: "people/hub", content: "HUB", tags: ["person"], metadata: {} });
  fv.put({ id: "ev", path: "meetings/ev", content: "EV", tags: ["meeting"], metadata: {} });
  fv.put({ id: "none", path: "x/none", content: "", tags: ["person"], metadata: {} });
  for (let i = 0; i < 9; i++) link("ev", `p${i}`, "attended-by");
  link("ev", "p0", "wikilink", "body");
  link("ev", "p0", "wikilink", "field"); // the same link written twice
  link("ev", "ev", "self");
  for (let i = 0; i < 250; i++) link(`m${i}`, "hub", i % 2 ? "attended-by" : "wikilink");
}

for (const d of ["0.7.9", "0.9.1"] as const) {
  test(`${d}: every client reads all links, flat, self-link once`, async () => {
    dialect = d;
    seed();
    const evLinks = [...Array.from({ length: 9 }, (_, i) => `ev attended-by p${i}`), "ev self ev", "ev wikilink p0"].sort();
    const hubLinks = Array.from({ length: 250 }, (_, i) => `m${i} ${i % 2 ? "attended-by" : "wikilink"} hub`).sort();

    for (const round of [1, 2]) {
      const one = await vaultClient().getNote("ev", { includeLinks: true });
      assert.equal(one.content, "EV", `round ${round}: the body is still there`);
      assert.deepEqual(sorted(one.links), evLinks);
      const people = await vaultClient().listNotes({ tags: ["person"], includeLinks: true });
      assert.deepEqual(people.map((n) => n.id).sort(), ["hub", "none"]);
      assert.deepEqual(sorted(people.find((n) => n.id === "hub")!.links), hubLinks);
      assert.deepEqual(people.find((n) => n.id === "none")!.links, []);
    }
    assert.deepEqual(sorted((await hygiene().getNote("hub", { includeLinks: true }))!.links!), hubLinks);
    assert.deepEqual(sorted((await hygiene().listNotes({ tag: "meeting", includeLinks: true }))[0]!.links!), evLinks);
    assert.deepEqual(sorted((await owner("/notes/ev?include_links=true&include_content=false")).links), evLinks);
    assert.deepEqual(sorted((await owner("/notes?tag=person&include_links=true")).find((n: any) => n.id === "hub").links), hubLinks);
  });

  test(`${d}: a write's answer never carries grouped links, and never a cut list`, async () => {
    dialect = d;
    seed();
    const small = await vaultClient().updateNote("none", { links: { add: [{ target: "hub", relationship: "knows" }] } });
    assert.deepEqual(sorted(small.links), ["none knows hub"]);
    const big = await vaultClient().updateNote("ev", { links: { add: [{ target: "hub", relationship: "about" }] } });
    if (d === "0.7.9") assert.equal(big.links!.length, 12);
    else assert.equal(big.links, undefined, "cut by the vault: left out, not shown as the whole");
  });

  test(`${d}: the calendar worker updates an existing event and keeps its links`, async () => {
    dialect = d;
    const people = Array.from({ length: 8 }, (_, i) => ({ email: `a${i}@example.test`, displayName: `Ada Number${i}` }));
    const event = { id: "evt1", summary: "Weekly", start: { dateTime: "2026-10-05T10:00:00-06:00" }, end: { dateTime: "2026-10-05T11:00:00-06:00" }, attendees: people };
    const sync = (e: unknown) =>
      syncCalendarWindow(new CalendarClient("someone@example.test", async () => JSON.stringify({ events: [e] })), vaultClient() as unknown as CalendarVault, {
        from: "2026-10-01T00:00:00Z", to: "2026-10-31T00:00:00Z", max: 250, shadow: false, deleteMode: "log", source: "worker", maxOrphans: 0, now: Date.UTC(2026, 9, 1),
      });
    const first = await sync(event);
    assert.deepEqual([first.created, first.failed], [1, 0]);
    assert.equal(edges.filter((e) => e.relationship === ATTENDED_BY).length, 8);

    const patches = () => fv.calls.filter((c) => c.method === "PATCH").length;
    const quiet = patches();
    const again = await sync(event);
    assert.deepEqual([again.unchanged, again.failed], [1, 0]);
    assert.equal(patches(), quiet, "all 8 links are seen, so nothing is written again");

    // The event has no location, so the worker wants `location: null`. A vault that stored no
    // such key (a PATCH with null removes it) must not make every pass rewrite the note.
    const stored = [...fv.notes.values()].find((n) => n.tags?.includes("meeting"))!;
    for (const k of Object.keys(stored.metadata!)) if (stored.metadata![k] === null) delete stored.metadata![k];
    assert.equal("location" in stored.metadata!, false);
    const third = await sync(event);
    assert.deepEqual([third.unchanged, third.updated, third.failed], [1, 0, 0]);
    assert.equal(patches(), quiet, "null and absent are the same: a second pass writes nothing");

    const moved = await sync({ ...event, location: "Room 9", attendees: [...people, { email: "new@example.test", displayName: "New Person" }] });
    assert.deepEqual([moved.updated, moved.failed], [1, 0]);
    const meeting = [...fv.notes.values()].find((n) => n.tags?.includes("meeting"))!;
    assert.equal(meeting.metadata!.location, "Room 9");
    const last = fv.calls.filter((c) => c.method === "PATCH" && c.path.endsWith(`/${meeting.id}`)).at(-1)!.body as any;
    assert.equal(last.links.add.length, 1, "only the new attendee is linked");
    assert.equal(edges.filter((e) => e.relationship === ATTENDED_BY).length, 9);
  });
}

test("0.7.9 costs one read per call; 0.9.1 two, once known", async () => {
  dialect = "0.7.9";
  seed();
  await vaultClient().getNote("ev", { includeLinks: true });
  await vaultClient().getNote("ev", { includeLinks: true });
  assert.deepEqual(linkReads, ["true", "true"]);
  dialect = "0.9.1"; // the vault is upgraded under a running Prism
  linkReads.length = 0;
  await vaultClient().getNote("ev", { includeLinks: true });
  assert.equal(linkReads.length, 3);
  linkReads.length = 0;
  await vaultClient().getNote("ev", { includeLinks: true });
  assert.equal(linkReads.length, 2);
  dialect = "0.7.9"; // and rolled back
  assert.equal((await vaultClient().getNote("ev", { includeLinks: true })).links!.length, 11);
});

test("0.9.1: a follow-up read that fails fails the call; a note deleted meanwhile does not", async () => {
  dialect = "0.9.1";
  seed();
  const follow = (u: URL) => (u.searchParams.get("include_links") ?? "").includes('"offset"');
  before = (u) => (follow(u) ? new Response("busy", { status: 503 }) : undefined);
  await assert.rejects(vaultClient().listNotes({ tags: ["person"], includeLinks: true }));
  const viaProxy = await api.request("/notes/hub?include_links=true", { headers: { cookie: sessionCookie(makeSession("owner@test.local")) } });
  assert.equal(viaProxy.status, 502);
  before = (u) => (follow(u) ? new Response("gone", { status: 404 }) : undefined);
  assert.equal((await vaultClient().listNotes({ tags: ["person"], includeLinks: true })).length, 2);
});

test("errors and the graph pass through the owner proxy as they came", async () => {
  dialect = "0.9.1";
  seed();
  const r = await api.request("/notes/nope?include_links=true", { headers: { cookie: sessionCookie(makeSession("owner@test.local")) } });
  assert.equal(r.status, 404);
  await assert.rejects(vaultClient().getNote("nope", { includeLinks: true }), (e: { status?: number }) => e.status === 404);
  linkReads.length = 0;
  await owner("/notes?format=graph&include_links=true&limit=10");
  assert.deepEqual(linkReads, ["true"], "one call, not rewritten");
});

test("flattenLinks: complete groups flatten; every sign of a cut gives null; links out of the vault are skipped", () => {
  const g = (o: object) => ({ relationship: "r", via: "direct", count: 1, items: [{ id: "b", path: "b" }], ...o });
  assert.deepEqual(flattenLinks("a", { out: [g({}), g({ items: [{ href: "https://example.test" }] })], in: [g({})] }), [
    { sourceId: "a", targetId: "b", relationship: "r" },
    { sourceId: "b", targetId: "a", relationship: "r" },
  ]);
  assert.equal(flattenLinks("a", { out: [g({ count: 6 })], in: [] }), null);
  assert.equal(flattenLinks("a", { out: [g({ more: true })], in: [] }), null);
  assert.equal(flattenLinks("a", { out: [], in: [], more: true }), null);
  assert.equal(flattenLinks("a", { out: [], in: [], also: { out: { groups: 1, links: 2 } } }), null);
  assert.equal(flattenLinks("a", { out: Array(5).fill({ id: "b", relationship: "r" }), in: [] }, true), null);
  assert.equal(flattenLinks("a", undefined), null);
});

test("a settings object is stored as sent (what was taken out is gone); any other object keeps its other keys", async () => {
  dialect = "0.9.1";
  const channels = { matrix: "@a:example.test", email: ["a@example.test"] };
  fv.put({ id: "db", path: "x/db", content: "", metadata: { prism_template_props: { a: 1, b: 2 }, prism_board: { v: { sort: "a" } }, channels } });
  await vaultClient().updateNote("db", { metadata: { prism_template_props: { b: 3 }, channels: { email: ["b@example.test"] } } });
  const md = () => fv.notes.get("db")!.metadata!;
  assert.deepEqual(md().prism_template_props, { b: 3 });
  assert.deepEqual(md().channels, { matrix: "@a:example.test", email: ["b@example.test"] }, "written in parts: the rest survives");
  const r = await api.request("/notes/db", {
    method: "PATCH", headers: { cookie: sessionCookie(makeSession("owner@test.local")), "Content-Type": "application/json" },
    body: JSON.stringify({ metadata: { prism_board: { w: {} } }, force: true }),
  });
  assert.equal(r.status, 200, await r.clone().text());
  assert.deepEqual(md().prism_board, { w: {} });
  assert.deepEqual(md().prism_template_props, { b: 3 }, "a field the write does not name is untouched");
});

test("a list the vault cut short and will not page is an error, and a worker then writes nothing", async () => {
  dialect = "0.9.1";
  seed();
  const rows = Array.from({ length: 1000 }, (_, i) => ({ id: `n${i}`, createdAt: "2026-01-01T00:00:00Z", links: { out: [], in: [] } }));
  const cut = { headers: { "X-Parachute-Warnings": encodeURIComponent(JSON.stringify([{ code: "limit_clamped", message: "m", requested: 50000, limit: 1000 }])) } };
  before = (u) => {
    if (!u.pathname.endsWith("/notes")) return undefined;
    return u.searchParams.has("cursor") ? Response.json({ error: "x" }, { status: 500 }) : Response.json(rows, cut);
  };
  await assert.rejects(vaultClient().listNotes({ tags: ["meeting"] }), /500/);
  await assert.rejects(vaultClient().listNotes({ tags: ["meeting"], includeLinks: true }), /500/);
  const run = syncCalendarWindow(new CalendarClient("someone@example.test", async () => JSON.stringify({ events: [{ id: "e", summary: "S", start: { date: "2026-10-05" }, end: { date: "2026-10-06" } }] })), vaultClient() as unknown as CalendarVault, {
    from: "2026-10-01T00:00:00Z", to: "2026-10-31T00:00:00Z", max: 250, shadow: false, deleteMode: "log", source: "worker", maxOrphans: 0, now: Date.UTC(2026, 9, 1),
  });
  await assert.rejects(run, /500/);
  assert.equal(fv.calls.filter((c) => c.method === "POST").length, 0, "a worker that cannot see every note creates none");
});

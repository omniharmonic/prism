/**
 * Lists of more than 1,000 notes. Vault 0.9 returns 1,000 at most and only says so in a header;
 * 0.7.x returns them all. Every client must give the same list, in the same order, from both,
 * and never a part of one. The fake answers as each server does (0.9.1: core/src/query-warnings.ts,
 * core/src/notes.ts `queryNotesPaged`).
 */
import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { fetchWholeList, wholeLists, PartialListError } from "@prism/core/list-all";
import { fetchWithLinks, forgetVaultLinks } from "@prism/core/vault-links";
import { api } from "../src/routes/api";
import { vaultClient } from "../src/parachute";
import { VaultApi, type Ctx } from "../../../scripts/vault-hygiene/lib";
import { resetDb, makeSession, sessionCookie } from "./helpers";

interface N { id: string; path: string; createdAt: string; updatedAt: number; tags: string[]; out: string[] }
interface Vault { cap: number | null; notes: N[]; asked: URLSearchParams[]; /** Runs before a cursor page (from 1) is answered. */ onPage?: (page: number) => Response | void }

/** `n` notes: ids unordered, 3 to a creation time (ties), last changed in another order again. */
function notes(n: number): N[] {
  return Array.from({ length: n }, (_, i) => ({
    id: `n${String((i * 7919) % 100003).padStart(6, "0")}`, path: `p/${i}`,
    createdAt: new Date(Date.UTC(2026, 0, 1) + Math.floor(i / 3) * 1000).toISOString(), updatedAt: (i * 31) % 1009, tags: ["t"], out: [],
  }));
}
const vault = (cap: number | null, n: number): Vault => ({ cap, notes: notes(n), asked: [] });
const by = (keys: Array<(n: N) => string | number>) => (a: N, b: N) => { for (const k of keys) { const x = k(a), y = k(b); if (x !== y) return x < y ? -1 : 1; } return 0; };

function ask(v: Vault, sp: URLSearchParams): Response {
  v.asked.push(new URLSearchParams(sp));
  const limit = Number(sp.get("limit") ?? 100);
  const over = v.cap !== null && limit > v.cap;
  const warn = over ? { headers: { "X-Parachute-Warnings": encodeURIComponent(JSON.stringify([{ code: "limit_clamped", message: `cut to ${v.cap} notes`, requested: limit, limit: v.cap }])) } } : undefined;
  const row = (n: N) => {
    const want = sp.get("include_links");
    const items = n.out.map((id) => ({ id, relationship: "r" }));
    const slice = want?.startsWith("{") ? (JSON.parse(want) as { direction: string; limit: number }) : null;
    const links = !want ? undefined
      : v.cap === null ? (want === "true" ? n.out.map((id) => ({ sourceId: n.id, targetId: id, relationship: "r" })) : undefined)
      : slice ? { direction: slice.direction, items: slice.direction === "out" ? items.slice(0, slice.limit) : [], ...(slice.direction === "out" && items.length > slice.limit ? { next_offset: slice.limit } : {}) }
      : { out: items.slice(0, 5), in: [] };
    return { id: n.id, path: n.path, createdAt: n.createdAt, tags: n.tags, ...(links ? { links } : {}) };
  };
  const cursor = sp.get("cursor");
  if (cursor !== null) {
    assert.ok(!sp.has("sort") && !sp.has("order_by") && !sp.has("offset") && !over, `the vault refuses this page read: ${sp}`);
    const early = v.onPage?.(v.asked.filter((q) => q.has("cursor")).length);
    if (early) return early;
    const [at, id] = cursor ? (JSON.parse(cursor) as [number, string]) : [-1, ""];
    const page = v.notes.filter((n) => n.updatedAt > at || (n.updatedAt === at && n.id > id)).sort(by([(n) => n.updatedAt, (n) => n.id])).slice(0, limit);
    const last = page.at(-1);
    return Response.json({ notes: page.map(row), next_cursor: last ? JSON.stringify([last.updatedAt, last.id]) : cursor });
  }
  if (over && sp.has("offset") && !sp.has("search")) return Response.json({ error_type: "invalid_query", code: "INVALID_QUERY", field: "limit" }, { status: 400 });
  const field = sp.get("order_by");
  const all = [...v.notes].sort(by([field === "updated_at" ? (n) => n.updatedAt : (n) => n.createdAt, (n) => n.id]));
  if (sp.get("sort") === "desc") all.reverse();
  const from = Number(sp.get("offset") ?? 0);
  const got = all.slice(from, from + Math.min(limit, v.cap ?? limit));
  if (sp.get("format") === "graph") {
    const ids = new Set(got.map((n) => n.id));
    return Response.json({ nodes: got.map((n) => ({ id: n.id, path: n.path, tags: n.tags })), edges: got.flatMap((n) => n.out.filter((t) => ids.has(t)).map((t) => ({ source: n.id, target: t, relationship: "r" }))) }, warn);
  }
  return Response.json(got.map(row), warn);
}

/** The vault as `send`; `/notes/<id>` answers the rest of its links. */
const send = (v: Vault) => async (path: string): Promise<Response> => {
  const [p, q] = path.split("?");
  if (p === "/notes") return ask(v, new URLSearchParams(q));
  const n = v.notes.find((x) => `/notes/${x.id}` === p)!;
  const s = JSON.parse(new URLSearchParams(q).get("include_links")!) as { direction: string; offset: number };
  return Response.json({ id: n.id, links: { direction: s.direction, items: s.direction === "out" ? n.out.slice(s.offset).map((id) => ({ id, relationship: "r" })) : [] } });
};
const read = async (v: Vault, q: string) => (await (await fetchWholeList(send(v), new URLSearchParams(q))).json()) as Array<{ id: string; path: string }>;
const ids = (rows: Array<{ id: string }>) => rows.map((r) => r.id);

const QUERIES = ["limit=50000&sort=desc", "limit=50000", "limit=50000&sort=desc&order_by=updated_at", "limit=50000&order_by=updated_at", "limit=50000&sort=desc&order_by=created_at", "limit=1500&sort=desc", "limit=1500&offset=700&sort=desc", "limit=50000&offset=0&sort=desc"];

for (const n of [0, 40, 999, 1000, 1001, 2000, 2500, 3000]) {
  test(`${n} notes: the same list and order as an uncapped vault gives`, async () => {
    for (const q of QUERIES) {
      const old = vault(null, n);
      const want = await read(old, q);
      assert.equal(old.asked.length, 1, "an uncapped vault is asked once");
      assert.deepEqual(ids(await read(vault(1000, n), q)), ids(want), q);
    }
  });
}

test("one request when nothing is missing: a small limit as it was, a large one over a short list", async () => {
  for (const q of ["limit=1000&offset=20&sort=desc", "limit=50", "", "limit=1000&cursor="]) {
    const v = vault(1000, 2500);
    await fetchWholeList(send(v), new URLSearchParams(q));
    assert.deepEqual(v.asked.map(String), [q]);
  }
  const v = vault(1000, 999);
  assert.equal((await read(v, "limit=50000&sort=desc")).length, 999);
  assert.equal(v.asked.length, 1, "the vault says it lowered the limit, but every note is there");
});

test("a page that fails is the answer: never the notes read so far", async () => {
  for (const at of [1, 2, 3, 4]) {
    const v = vault(1000, 2500);
    v.onPage = (page) => (page === at ? Response.json({ error: "busy" }, { status: 503 }) : undefined);
    assert.equal((await fetchWholeList(send(v), new URLSearchParams("limit=50000"))).status, 503, `page ${at}`);
    const thrown = vault(1000, 2500);
    thrown.onPage = (page) => { if (page === at) throw new Error("socket closed"); };
    await assert.rejects(read(thrown, "limit=50000"), /socket closed/);
  }
});

test("notes that change, come and go during the walk: each listed once, as it is now", async () => {
  const v = vault(1000, 2500);
  const early = [...v.notes].sort(by([(n) => n.updatedAt, (n) => n.id]));
  v.onPage = (page) => {
    if (page === 2) { early[0]!.updatedAt = 5000; early[0]!.path = "p/changed"; } // already read, comes round again
    if (page === 3) v.notes.push({ id: "new", path: "p/new", createdAt: "2027-01-01T00:00:00.000Z", updatedAt: 6000, tags: ["t"], out: [] });
  };
  const got = await read(v, "limit=50000&sort=desc");
  assert.equal(got.length, 2501);
  assert.equal(new Set(ids(got)).size, 2501);
  assert.equal(got.find((n) => n.id === early[0]!.id)!.path, "p/changed");
  assert.equal(got[0]!.id, "new", "in its place in the order asked for");
});

test("what cannot be read in pages is an error, and so is paging that stands still", async () => {
  for (const q of ["search=x&limit=5000", "semantic=x&limit=5000", "near[note_id]=a&limit=5000", "order_by=priority&limit=5000"]) await assert.rejects(read(vault(1000, 1500), q), PartialListError, q);
  assert.equal((await read(vault(1000, 40), "search=x&limit=5000")).length, 40, "nothing was cut");
  for (const bad of [{ notes: [{ id: "a", createdAt: "x" }], next_cursor: "" }, { notes: [{ id: "a", createdAt: "x" }] }, [], { notes: [{}] }]) {
    const v = vault(1000, 1500);
    v.onPage = () => Response.json(bad);
    await assert.rejects(read(v, "limit=50000"), /did not advance|unexpected answer/);
  }
});

/** One note linked to 130 others, the rest in a ring. */
function linked(cap: number | null, n: number): Vault {
  const v = vault(cap, n);
  v.notes.forEach((x, i) => { x.out = i ? [v.notes[(i + 1) % n]!.id] : v.notes.slice(1, 131).map((y) => y.id); });
  return v;
}
test("links and the graph are whole too", async () => {
  forgetVaultLinks();
  const sp = new URLSearchParams("limit=50000&sort=desc");
  const both = await Promise.all([null, 1000].map(async (cap, i) => (await fetchWithLinks(wholeLists(send(linked(cap, 2500))), `k${i}`, "/notes", sp)).json() as Promise<Array<{ id: string; links: Array<{ targetId: string }> }>>));
  const flat = (rows: (typeof both)[0]) => rows.map((n) => `${n.id}: ${n.links.map((l) => l.targetId).join()}`);
  assert.deepEqual(flat(both[1]!), flat(both[0]!));
  const graphs = await Promise.all([null, 1000].map(async (cap) => (await fetchWholeList(send(linked(cap, 2500)), new URLSearchParams("format=graph&include_links=true&limit=10000"))).json() as Promise<{ nodes: unknown[]; edges: unknown[] }>));
  assert.equal(graphs[1]!.edges.length, 2499 + 130);
  assert.deepEqual(graphs[1], graphs[0]);
});

const realFetch = globalThis.fetch;
beforeEach(() => { resetDb(); forgetVaultLinks(); });
afterEach(() => { globalThis.fetch = realFetch; });

test("the server client, the owner's /api/notes, and the hygiene client list every note", async () => {
  for (const cap of [null, 1000]) {
    const v = vault(cap, 2500);
    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
      return url.pathname.endsWith("/api/notes") ? ask(v, url.searchParams) : Response.json({}, { status: 404 });
    }) as typeof fetch;
    const want = ids(await read(vault(null, 2500), "limit=50000&sort=desc"));
    assert.deepEqual(ids(await vaultClient().listNotes()), want);
    assert.deepEqual(ids(await vaultClient().listNotes({ includeLinks: true })), want);
    const hygiene = new VaultApi({ fetch: (u: string, i?: RequestInit) => fetch(u, i) } as unknown as Ctx, new URL("http://vault.test"), "default", "t");
    assert.deepEqual(ids(await hygiene.listNotes()), want);
    const headers = { cookie: sessionCookie(makeSession("owner@test.local")) };
    for (const q of ["limit=50000&sort=desc", "limit=50000&sort=desc&include_links=true"]) {
      const r = await api.request(`/notes?${q}`, { headers });
      assert.equal(r.status, 200);
      assert.deepEqual(ids((await r.json()) as Array<{ id: string }>), want, q);
    }
    v.onPage = () => Response.json({}, { status: 500 });
    if (cap) await assert.rejects(vaultClient().listNotes(), (e: { status?: number }) => e.status === 500);
    if (cap) assert.equal((await api.request("/notes?limit=49999&sort=desc", { headers })).status, 500);
  }
});

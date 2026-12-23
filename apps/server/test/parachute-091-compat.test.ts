/**
 * Parachute 0.9.1 compatibility (scope plan M3 step 2, items P1–P6): every place Prism
 * reads or writes tag schemas, or lists tags, works against a vault shaped like 0.7.9
 * (no `/api/types`, 404) AND one shaped like 0.9.1 (schema 34: every name with fields is
 * a type at `/api/types`; `/api/tags` lists plain tags only and refuses schema writes
 * with 422 `use_types_endpoint`). Response shapes are 0.9.1-pre.3's
 * (`packages/vault/core/src/rest/tags.ts`): a `/types` row is
 * `{name, count, expanded_count, [origin], [hidden]}` plus, with `include_schema`,
 * `{description, fields, relationships, parent_names, created_at, updated_at}`.
 */
import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { api } from "../src/routes/api";
import { vaultClient } from "../src/parachute";
import { resetTreeForTests } from "../src/tree";
import { resetDatabaseCachesForTests, setSchemaAdminMinter } from "../src/routes/databases";
import { seedTagSchemas } from "../scripts/lib/seed-tag-schemas";
import { VaultApi, type Ctx } from "../../../scripts/vault-hygiene/lib";
import {
  forgetVaultTypes,
  isUseTypesEndpoint,
  mergeTagRows,
  schemaPath,
  vaultHasTypes,
  VAULT_TYPES_TTL_MS,
} from "@prism/core/vault-types";
import { installFakeVault, resetDb, makeSession, sessionCookie, grantUser, type FakeVault } from "./helpers";

const API = "http://vault.test/vault/default/api";
const OWNER = "owner@test.local";
const login = (email: string) => sessionCookie(makeSession(email));
const J = { "content-type": "application/json" };
function req(path: string, init: RequestInit & { cookie?: string } = {}) {
  const headers = new Headers(init.headers);
  if (init.cookie) headers.set("cookie", init.cookie);
  return api.request(path, { ...init, headers });
}

interface Row {
  name: string;
  count: number;
  description: string | null;
  fields: Record<string, unknown> | null;
  parent_names?: string[] | null;
}

/**
 * A schema store in front of the shared fake vault. `v091` switches the dialect:
 *  - 0.7.9: GET /tags lists every row (fields included); PUT /tags/<n> upserts; /types → 404.
 *  - 0.9.1: a row with fields is a TYPE. GET /tags lists plain rows only (no fields key);
 *    GET /types lists types; PUT /tags/<n> with fields, or naming a type, → 422
 *    use_types_endpoint; PUT /types/<n> upserts (fields merge, as the vault does).
 */
function schemaVault(fv: FakeVault, rows: Row[], v091: boolean) {
  const calls: Array<{ method: string; path: string; search: string; body?: any }> = [];
  const isType = (r: Row) => !!r.fields && Object.keys(r.fields).length > 0;
  const inner = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    const method = (init?.method ?? "GET").toUpperCase();
    const m = url.pathname.match(/^\/vault\/default\/api\/(tags|types)(?:\/([^/]+))?$/);
    if (!m) return inner(input, init);
    const [, space, rawName] = m;
    const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
    calls.push({ method, path: url.pathname, search: url.search, body });
    if (space === "types" && !v091) return Response.json({ error: "Not found" }, { status: 404 });
    if (method === "GET" && !rawName) {
      if (!v091) return Response.json(rows.map((r) => ({ ...r })));
      if (space === "tags") return Response.json(rows.filter((r) => !isType(r)).map(({ name, count, description }) => ({ name, count, ...(description ? { description } : {}) })));
      const schema = url.searchParams.get("include_schema") === "true";
      return Response.json(
        rows.filter(isType).map((r) => ({
          name: r.name,
          count: r.count,
          expanded_count: r.count,
          ...(schema ? { description: r.description, fields: r.fields, relationships: null, parent_names: r.parent_names ?? null, created_at: null, updated_at: null } : {}),
        })),
      );
    }
    if (method === "PUT" && rawName) {
      const name = decodeURIComponent(rawName);
      const row = rows.find((r) => r.name === name);
      if (v091 && space === "tags" && (body.fields !== undefined || body.parent_names !== undefined || (row && isType(row)))) {
        return Response.json({ error: "use PUT /api/types", error_type: "use_types_endpoint", hint: `use PUT /api/types/${rawName}` }, { status: 422 });
      }
      const fields = body.replace_fields ? body.fields : { ...(row?.fields ?? {}), ...(body.fields ?? {}) };
      if (row) Object.assign(row, { description: body.description ?? row.description, fields, ...(body.parent_names ? { parent_names: body.parent_names } : {}) });
      else rows.push({ name, count: 0, description: body.description ?? null, fields, parent_names: body.parent_names ?? null });
      return Response.json({ ok: true });
    }
    return Response.json({ error: "unexpected" }, { status: 500 });
  }) as typeof fetch;
  return {
    calls,
    puts: () => calls.filter((c) => c.method === "PUT"),
    restore: () => {
      globalThis.fetch = inner;
    },
  };
}

const startRows = (): Row[] => [
  { name: "task", count: 4, description: "Work items", fields: { status: { type: "string" } } },
  { name: "person", count: 2, description: "People", fields: { email: { type: "string" } } },
  { name: "misc", count: 7, description: null, fields: null },
];

let fv: FakeVault;
let sv: ReturnType<typeof schemaVault> | null = null;
beforeEach(() => {
  resetDb();
  resetTreeForTests();
  resetDatabaseCachesForTests(); // also forgets the /types probe
  fv = installFakeVault();
  setSchemaAdminMinter(async () => "admin-jwt-for-test");
});
afterEach(() => {
  sv?.restore();
  sv = null;
  setSchemaAdminMinter(null);
  fv.restore();
  forgetVaultTypes();
});

// ── the shared probe (@prism/core/vault-types) ─────────────────────────────────

test("probe: 404 is 0.7.x (remembered), a JSON list is 0.9 (remembered), anything else decides nothing", async () => {
  let hits = 0;
  const answer = (status: number, body: unknown) => async () => {
    hits++;
    return new Response(typeof body === "string" ? body : JSON.stringify(body), { status });
  };
  assert.equal(await vaultHasTypes("http://a/vault/v/api", answer(404, { error: "Not found" })), false);
  assert.equal(await vaultHasTypes("http://a/vault/v/api/", answer(200, [])), false, "a cached answer, same base with a slash");
  assert.equal(hits, 1);
  assert.equal(await vaultHasTypes("http://b/vault/v/api", answer(200, [{ name: "person", count: 1 }])), true);
  assert.equal(await vaultHasTypes("http://b/vault/v/api", answer(404, {})), true);
  assert.equal(hits, 2);
  for (const [status, body] of [[401, {}], [500, "boom"], [200, { not: "a list" }], [200, "<html>"]] as const) {
    hits = 0;
    assert.equal(await vaultHasTypes("http://c/vault/v/api", answer(status, body)), false, `${status} ${JSON.stringify(body)}`);
    assert.equal(await vaultHasTypes("http://c/vault/v/api", answer(200, [])), true, "not remembered: the next call probes again");
    assert.equal(hits, 2);
    forgetVaultTypes("http://c/vault/v/api");
  }
  assert.equal(await vaultHasTypes("http://d/vault/v/api", async () => { throw new Error("ECONNREFUSED"); }), false);
  assert.equal(await vaultHasTypes("http://d/vault/v/api", answer(200, [])), true, "a network error is not remembered");
  assert.ok(VAULT_TYPES_TTL_MS <= 10 * 60_000, "an upgrade under a running Prism is noticed within minutes");
});

test("probe: sends the caller's headers to <api>/types", async () => {
  let seen: { url: string; auth: string | null } | null = null;
  await vaultHasTypes("http://e/vault/v/api", async (url, init) => {
    seen = { url, auth: new Headers(init?.headers).get("authorization") };
    return Response.json([]);
  }, { Authorization: "Bearer read-tok" });
  assert.deepEqual(seen, { url: "http://e/vault/v/api/types", auth: "Bearer read-tok" });
});

test("helpers: schemaPath, isUseTypesEndpoint, mergeTagRows", () => {
  assert.equal(schemaPath(false, "a b"), "/tags/a%20b");
  assert.equal(schemaPath(true, "person"), "/types/person");
  assert.equal(isUseTypesEndpoint('{"error_type":"use_types_endpoint"}'), true);
  assert.equal(isUseTypesEndpoint({ error_type: "tag_field_conflict" }), false);
  assert.equal(isUseTypesEndpoint("not json"), false);
  const tags = [{ name: "misc", count: 1 }, { name: "person", count: 9 }];
  assert.deepEqual(mergeTagRows(tags, []), tags, "0.7.x: the list is unchanged");
  const merged = mergeTagRows(tags, [{ name: "person", count: 4, fields: {} }, { name: "task", count: 2 }] as Array<{ name: string; count: number }>);
  assert.deepEqual(merged.map((r) => r.name), ["misc", "person", "task"]);
  assert.equal(merged[1]!.count, 4, "the type row wins in place");
});

// ── P1/P2: database views (routes/databases.ts) ─────────────────────────────────

for (const v091 of [false, true]) {
  const label = v091 ? "0.9.1" : "0.7.9";

  test(`P1 ${label}: /schemas shows every schema`, async () => {
    sv = schemaVault(fv, startRows(), v091);
    const r = await req("/schemas", { cookie: login(OWNER) });
    assert.equal(r.status, 200);
    const body = (await r.json()) as { schemas: Record<string, { fields: Record<string, unknown>; description: string | null }> };
    assert.deepEqual(Object.keys(body.schemas).sort(), ["person", "task"]);
    assert.deepEqual(body.schemas.person!.fields.email, { type: "string" });
    assert.equal(body.schemas.task!.description, "Work items");
    assert.equal(sv.calls.some((c) => c.path.endsWith("/types") && c.search === "?include_schema=true"), v091);
  });

  test(`P2 ${label}: a schema edit is written where the vault takes it`, async () => {
    sv = schemaVault(fv, startRows(), v091);
    const r = await req("/schemas/task", { method: "PUT", cookie: login(OWNER), headers: J, body: JSON.stringify({ fields: { size: { type: "number" } } }) });
    assert.equal(r.status, 200, await r.clone().text());
    const puts = sv.puts();
    assert.equal(puts.length, 1);
    assert.equal(puts[0]!.path, `/vault/default/api/${v091 ? "types" : "tags"}/task`);
    assert.deepEqual(Object.keys(puts[0]!.body.fields).sort(), ["size", "status"]);
    const after = (await (await req("/schemas", { cookie: login(OWNER) })).json()) as { schemas: Record<string, { fields: object }> };
    assert.deepEqual(Object.keys(after.schemas.task!.fields).sort(), ["size", "status"]);
  });
}

test("P2: a vault upgraded since the probe (422 use_types_endpoint on /tags) is written to /types", async () => {
  // The probe ran while the vault was still 0.7.9 …
  sv = schemaVault(fv, startRows(), false);
  assert.equal(await vaultHasTypes(API, (u, i) => fetch(u, i)), false);
  sv.restore();
  // … then it became 0.9.1.
  sv = schemaVault(fv, startRows(), true);
  const r = await req("/schemas/task", { method: "PUT", cookie: login(OWNER), headers: J, body: JSON.stringify({ fields: { size: { type: "number" } } }) });
  assert.equal(r.status, 200, await r.clone().text());
  assert.deepEqual(sv.puts().map((p) => p.path), ["/vault/default/api/tags/task", "/vault/default/api/types/task"]);
});

// ── P6: tag lists ───────────────────────────────────────────────────────────

for (const v091 of [false, true]) {
  const label = v091 ? "0.9.1" : "0.7.9";

  test(`P6 ${label}: vaultClient.getTags lists plain tags and types`, async () => {
    sv = schemaVault(fv, startRows(), v091);
    const tags = await vaultClient().getTags();
    assert.deepEqual(tags.map((t) => t.tag).sort(), ["misc", "person", "task"]);
    assert.equal(tags.find((t) => t.tag === "person")!.count, 2);
  });

  test(`P6 ${label}: the owner's GET /api/tags (passthrough) includes the types`, async () => {
    sv = schemaVault(fv, startRows(), v091);
    // The owner passthrough reuses a 200 for a few seconds per URL: one URL per dialect.
    const q = `dialect=${label}`;
    const r = await req(`/tags?${q}`, { cookie: login(OWNER) });
    assert.equal(r.status, 200);
    const rows = (await r.json()) as Array<{ name: string; count: number }>;
    assert.deepEqual(rows.map((t) => t.name).sort(), ["misc", "person", "task"]);
    if (!v091) {
      // 0.7.x: exactly the vault's answer.
      assert.deepEqual(rows, startRows().map((r) => ({ ...r })));
    }
    const withSchema = (await (await req(`/tags?include_schema=true&${q}`, { cookie: login(OWNER) })).json()) as Array<{ name: string; fields?: object | null }>;
    assert.deepEqual(withSchema.find((t) => t.name === "person")!.fields, { email: { type: "string" } });
  });

  test(`P6 ${label}: a member's GET /api/tags lists only granted names, types included`, async () => {
    sv = schemaVault(fv, startRows(), v091);
    grantUser("kai@test.local", "tag", "person", "view");
    const r = await req("/tags", { cookie: login("kai@test.local") });
    assert.equal(r.status, 200);
    assert.deepEqual(await r.json(), [{ tag: "person", count: 2 }]);
  });
}

// ── P3: seedTagSchemas (prism-setup, seed.ts, vault onboarding) ───────────────────

test("P3 0.9.1: the seed reads schemas from /types and writes to /types only", async () => {
  sv = schemaVault(fv, startRows(), true);
  const res = await seedTagSchemas({
    vaultUrl: "http://vault.test",
    vault: "default",
    token: "read",
    adminToken: "admin",
    schemas: {
      person: { description: "People", fields: { email: { type: "string" }, phone: { type: "string" } } },
      project: { description: "Projects", fields: { status: { type: "string" } }, parent_names: ["work"] } as never,
      misc: { description: "Misc" },
    },
  });
  assert.deepEqual(res.updated, ["person"]);
  assert.deepEqual(res.created.sort(), ["misc", "project"], "a bare plain tag gets its description, as on 0.7.9");
  assert.deepEqual(res.details.person!.addedFields, ["phone"], "the declared field read from /types is not re-added");
  const puts = sv.puts();
  assert.ok(puts.length === 3 && puts.every((p) => p.path.startsWith("/vault/default/api/types/")), JSON.stringify(puts.map((p) => p.path)));
  assert.deepEqual(puts.find((p) => p.path.endsWith("/project"))!.body.parent_names, ["work"]);
});

test("P3 0.7.9: the seed stays on /tags", async () => {
  sv = schemaVault(fv, startRows(), false);
  const res = await seedTagSchemas({
    vaultUrl: "http://vault.test",
    vault: "default",
    token: "read",
    adminToken: "admin",
    schemas: { person: { description: "People", fields: { phone: { type: "string" } } } },
  });
  assert.deepEqual(res.updated, ["person"]);
  assert.deepEqual(sv.puts().map((p) => p.path), ["/vault/default/api/tags/person"]);
});

// ── P5: the vault-hygiene client (daily vault lint, schema fixes) ──────────────────

for (const v091 of [false, true]) {
  test(`P5 ${v091 ? "0.9.1" : "0.7.9"}: VaultApi.getTags sees every schema and putTag writes where the vault takes it`, async () => {
    sv = schemaVault(fv, startRows(), v091);
    const ctx = { fetch: (u: string | URL | Request, i?: RequestInit) => fetch(u, i) } as unknown as Ctx;
    const vault = new VaultApi(ctx, new URL("http://vault.test"), "default", "read");
    const tags = await vault.getTags();
    assert.deepEqual(tags.find((t) => t.name === "task")!.fields, { status: { type: "string" } });
    assert.deepEqual(tags.map((t) => t.name).sort(), ["misc", "person", "task"]);
    await vault.putTag("task", { description: "Work items", fields: { status: { type: "string" } }, replace_fields: true }, "admin");
    assert.deepEqual(sv.puts().map((p) => p.path), [`/vault/default/api/${v091 ? "types" : "tags"}/task`]);
  });
}

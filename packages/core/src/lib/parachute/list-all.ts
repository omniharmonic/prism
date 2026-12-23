/**
 * Whole note lists from a Parachute vault that caps them.
 *
 * Vault 0.9 returns at most 1,000 notes per `GET /notes`, whatever `limit` asks for: the answer is a
 * 200 that is simply short, and only the `X-Parachute-Warnings` header says so. Vault 0.7.x has no cap.
 * A worker that takes the short list for the whole one creates again what it does not see and removes
 * what is "missing" (2026-12-21: chats were filed twice).
 *
 * `fetchWholeList` asks exactly as the caller did. Only when the vault really cut the answer does it
 * read the list in cursor pages and hand back what an uncapped vault would have: same rows, same
 * order, same `offset`/`limit`. It never answers with a part: a page that fails IS the answer (a
 * failed response), and a list that cannot be read in pages is an error.
 *
 * Why the cursor and not `offset`: a note created or deleted during an offset walk shifts the rows, so
 * one can fall between two pages. The cursor walks by last change, so a note changed meanwhile comes
 * round again (the later copy is kept) and none is skipped. The caller's order is restored at the end.
 *
 * Environment-neutral: the caller passes how to send a GET (its own auth, retry and timeout).
 */
import { linkSlice, restOfLinks, flatLinks, type SendGet } from "./vault-links";

type Row = Record<string, unknown> & { id: string };
const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);

/** What 0.9 returns at most, and so the page size. */
export const VAULT_LIST_MAX = 1000;
/** A runaway guard: two million notes. */
const MAX_PAGES = 2000;

/** The vault returned part of a list and there is no way to read the rest. */
export class PartialListError extends Error {
  constructor(what: string) {
    super(`${what}: the vault returned only part of the list, and the rest cannot be read; refusing to use it`);
    this.name = "PartialListError";
  }
}

/** The vault's own maximum, when it says it lowered the `limit` of this request; else null.
 *  It says so for EVERY request over its maximum, also when fewer notes matched and none is missing. */
export function loweredLimit(resp: Response): number | null {
  const raw = resp.headers.get("x-parachute-warnings");
  if (!raw) return null;
  let text = raw;
  try { text = decodeURIComponent(raw); } catch { /* read the raw text */ }
  if (!text.includes("limit_clamped")) return null;
  try {
    const w = (JSON.parse(text) as unknown[]).find((x) => isObject(x) && x.code === "limit_clamped") as { limit?: unknown } | undefined;
    if (typeof w?.limit === "number") return w.limit;
  } catch { /* the code is there, the number is not readable */ }
  return VAULT_LIST_MAX;
}

/** 0.9 refuses `offset` together with a `limit` over its maximum (400, about `limit`). */
const refusesLimit = (status: unknown, text: string) => status === 400 && /"field"\s*:\s*"limit"/.test(text);

const cmp = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

/** The walked rows (oldest change first) in the order the query asked for. */
function inOrder(rows: Row[], sp: URLSearchParams, what: string): Row[] {
  const by = sp.get("order_by") ?? "created_at";
  if (by === "created_at") {
    if (rows.some((r) => typeof r.createdAt !== "string")) throw new PartialListError(what);
    rows.sort((a, b) => cmp(a.createdAt as string, b.createdAt as string) || cmp(a.id, b.id));
  } else if (by !== "updated_at") throw new PartialListError(what);
  return sp.get("sort") === "desc" ? rows.reverse() : rows;
}

/** Every row of the query, in cursor pages. A failed response is returned as it came. */
async function walk(send: SendGet, sp: URLSearchParams, what: string): Promise<Row[] | Response> {
  const q = new URLSearchParams(sp);
  for (const k of ["sort", "order_by", "offset"]) q.delete(k);
  q.set("limit", String(VAULT_LIST_MAX));
  const rows = new Map<string, Row>();
  let cursor = "";
  for (let i = 0; i < MAX_PAGES; i++) {
    q.set("cursor", cursor);
    const resp = await send(`/notes?${q}`);
    if (!resp.ok) return resp;
    const page = (await resp.json()) as unknown;
    if (!isObject(page) || !Array.isArray(page.notes)) throw new Error(`${what}: unexpected answer to a page read`);
    // Only an empty page is the end: a short one may be followed by notes changed since.
    if (!page.notes.length) return [...rows.values()];
    for (const n of page.notes as unknown[]) {
      if (!isObject(n) || typeof n.id !== "string") throw new Error(`${what}: unexpected answer to a page read`);
      rows.delete(n.id); // seen before: it changed since, so its later copy and later place count
      rows.set(n.id, n as Row);
    }
    if (typeof page.next_cursor !== "string" || page.next_cursor === cursor) throw new Error(`${what}: the vault's paging did not advance`);
    cursor = page.next_cursor;
  }
  throw new Error(`${what}: too many pages`);
}

const answer = (body: unknown) => Response.json(body);

/**
 * GET `/notes` with `sp`: the vault's own answer when it is whole, else the whole list read in pages.
 * `format=graph` too (nodes, and the edges between them). Anything that is not a list over the
 * vault's maximum goes out as it is, in one request. A failed response is returned as it came.
 */
export async function fetchWholeList(send: SendGet, sp: URLSearchParams): Promise<Response> {
  const limit = Number(sp.get("limit"));
  const offset = Number(sp.get("offset") ?? 0) || 0;
  const large = limit > VAULT_LIST_MAX && !sp.has("cursor") && !sp.has("aggregate");
  const q = new URLSearchParams(sp);
  // 0.9 refuses any `offset` beside a large limit, 0 included, where it means nothing.
  if (large && !offset) q.delete("offset");
  if (!large) return send(`/notes?${q}`);

  const graph = sp.get("format") === "graph";
  const what = `GET /notes?${q}`;
  let first: Response | null = null;
  try {
    first = await send(`/notes?${q}`);
  } catch (e) {
    // A client that throws on a refusal, with the status and the answer in the error.
    if (!offset || !refusesLimit((e as { status?: unknown } | null)?.status, String((e as Error)?.message))) throw e;
  }
  if (first) {
    if (first.ok) {
      const max = loweredLimit(first);
      if (max === null) return first;
      const text = await first.text();
      const body = JSON.parse(text) as unknown;
      const got = Array.isArray(body) ? body : isObject(body) && Array.isArray(body.nodes) ? body.nodes : null;
      if (got && got.length < max) return new Response(text, { status: first.status, headers: { "Content-Type": first.headers.get("content-type") ?? "application/json" } });
    } else {
      const text = first.status === 400 && offset ? await first.clone().text() : "";
      if (!refusesLimit(first.status, text)) return first;
    }
  }

  // Ranked and neighbourhood answers have no pages.
  if (["search", "semantic"].some((k) => sp.has(k)) || [...sp.keys()].some((k) => k === "near" || k.startsWith("near["))) throw new PartialListError(what);
  if (graph) {
    q.delete("format");
    q.set("include_content", "false");
    q.set("include_metadata", "false");
    if (sp.get("include_links") === "true") q.set("include_links", linkSlice("out"));
    else q.delete("include_links");
  }
  const walked = await walk(send, q, what);
  if (walked instanceof Response) return walked;
  const rows = inOrder(walked, sp, what).slice(offset, offset + limit);
  if (!graph) return answer(rows);

  const ids = new Set(rows.map((r) => r.id));
  const edges = new Map<string, { source: string; target: string; relationship: string }>();
  for (const r of rows) {
    if (!q.has("include_links")) break;
    const { links, next } = flatLinks(r.id, "out", r.links);
    if (next !== null) links.push(...(await restOfLinks(send, r.id, "out", next)));
    for (const l of links) if (ids.has(l.targetId)) edges.set(`${l.sourceId}\u0000${l.targetId}\u0000${l.relationship}`, { source: l.sourceId, target: l.targetId, relationship: l.relationship });
  }
  return answer({ nodes: rows.map((r) => ({ id: r.id, path: r.path ?? null, tags: r.tags ?? [] })), edges: [...edges.values()] });
}

/** `send` for a client whose every note list must be whole: `/notes?…` through `fetchWholeList`, the rest as is. */
export function wholeLists(send: SendGet): SendGet {
  return (path) => (path.startsWith("/notes?") ? fetchWholeList(send, new URLSearchParams(path.slice("/notes?".length))) : send(path));
}

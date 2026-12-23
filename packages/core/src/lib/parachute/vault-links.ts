/**
 * Parachute 0.9 compatibility: a note's links (and, at the end, object fields in a write).
 * Lists the vault cuts at 1,000 notes are `list-all.ts`.
 *
 * Vault 0.7.x answers `include_links=true` with every link of the note, flat:
 *   `links: [{sourceId, targetId, relationship, createdAt, …}]`.
 * Vault 0.9 changed the shape AND cut it:
 *   - one note:  `links: {out: [{relationship, via, count, more?, items: [{id, path}]}], in: […], also?, more?}`
 *     with at most 5 items a group and 12 groups each way;
 *   - a list:    `links: {out: [{id, path, relationship, via}], in: […]}`, at most 5 each way, with NO marker
 *     when there are more.
 * Reading that as "the links" would make a worker believe links are missing, or a person merge
 * drop them. The complete form on 0.9 is the slice, `include_links={"direction":"out","limit":100}`
 * → `links: {direction, items, next_offset?}`, one direction at a time, paged by `offset`.
 *
 * `fetchWithLinks` reads whichever dialect the vault speaks and always answers with the flat,
 * complete list. A list that cannot be completed is an ERROR, never a short answer.
 *
 * Environment-neutral: the caller passes how to send a GET (its own auth, retry and timeout).
 */

export interface FlatLink {
  sourceId: string;
  targetId: string;
  relationship: string;
  metadata?: unknown;
}

/** Sends a GET for a path under the vault's `/api` (`/notes?…`). */
export type SendGet = (pathAndQuery: string) => Promise<Response>;

type Json = Record<string, unknown>;
const isObject = (v: unknown): v is Json => !!v && typeof v === "object" && !Array.isArray(v);

/** The most links one slice carries (the vault's own maximum). */
const SLICE = 100;
/** Follow-up reads (notes with more than one slice) in flight at once. */
const PARALLEL = 4;
/** A runaway guard: 1,000 slices = 100,000 links one way on one note. */
const MAX_SLICES = 1000;

/** `include_links` for one direction of a note's links, on 0.9. */
export const linkSlice = (direction: "out" | "in", offset = 0) => JSON.stringify({ direction, limit: SLICE, ...(offset ? { offset } : {}) });

/** One 0.9 link item as a flat link of `noteId`. Null for a link out of the vault (`href`): 0.7.x never listed those. */
function flatItem(noteId: string, direction: "out" | "in", item: unknown, group?: Json): FlatLink | null {
  if (!isObject(item) || typeof item.id !== "string") return null;
  const relationship = typeof item.relationship === "string" ? item.relationship : group?.relationship;
  if (typeof relationship !== "string") return null;
  return {
    ...(direction === "out" ? { sourceId: noteId, targetId: item.id } : { sourceId: item.id, targetId: noteId }),
    relationship,
    ...(item.metadata !== undefined ? { metadata: item.metadata } : {}),
  };
}

/** One entry per (source, target, relationship), as 0.7.x stored them: 0.9 lists a self-link in both
 *  directions, and a link written both in the body and in a field twice. */
function dedupe(links: FlatLink[]): FlatLink[] {
  const seen = new Map<string, FlatLink>();
  for (const l of links) {
    const k = `${l.sourceId}\u0000${l.targetId}\u0000${l.relationship}`;
    if (!seen.has(k)) seen.set(k, l);
  }
  return [...seen.values()];
}

/**
 * A `links` value as the flat list, or null when 0.9 CUT it (or it is no links value at all).
 * For answers that cannot be asked again, such as the note a write returns.
 * `perList`: the value came from a list answer, where 0.9 does not say that it cut (5 = maybe more).
 */
export function flattenLinks(noteId: string, links: unknown, perList = false): FlatLink[] | null {
  if (Array.isArray(links)) return links as FlatLink[];
  if (!isObject(links) || !Array.isArray(links.out) || !Array.isArray(links.in)) return null;
  if (links.more || links.also) return null;
  const out: FlatLink[] = [];
  for (const direction of ["out", "in"] as const) {
    const entries = links[direction] as unknown[];
    if (perList && entries.length >= 5) return null;
    for (const e of entries) {
      if (isObject(e) && Array.isArray(e.items)) {
        if (e.more || (typeof e.count === "number" && e.count > e.items.length)) return null;
        for (const i of e.items) {
          const l = flatItem(noteId, direction, i, e);
          if (l) out.push(l);
        }
      } else {
        const l = flatItem(noteId, direction, e);
        if (l) out.push(l);
      }
    }
  }
  return dedupe(out);
}

/** The note a write returned, with flat `links`; without the key when 0.9 cut them. Changes `note` in place. */
export function normalizeEcho<T>(note: T): T {
  if (isObject(note) && isObject(note.links)) {
    const flat = typeof note.id === "string" ? flattenLinks(note.id, note.links) : null;
    if (flat) (note as Json).links = flat;
    else delete (note as Json).links;
  }
  return note;
}

/** Vaults (by `key`) seen to answer with 0.9's links. Forgotten when one answers otherwise. */
const sliced = new Set<string>();
/** Tests. */
export function forgetVaultLinks(): void {
  sliced.clear();
}

/** The notes in an answer: one note, a list, or a cursor page. */
function notesOf(body: unknown): Json[] {
  if (Array.isArray(body)) return body.filter(isObject);
  if (!isObject(body)) return [];
  if (Array.isArray(body.notes)) return body.notes.filter(isObject);
  return typeof body.id === "string" ? [body] : [];
}

const isSlice = (v: unknown): v is Json & { items: unknown[] } => isObject(v) && Array.isArray(v.items);

/** The links in a slice, flat, and where the next slice starts (null: these are all). Not a slice, or cut without saying where: throws. */
export function flatLinks(id: string, direction: "out" | "in", s: unknown): { links: FlatLink[]; next: number | null } {
  if (!isSlice(s)) throw new Error(`links of ${id}: unexpected answer from the vault`);
  const links = s.items.map((i) => flatItem(id, direction, i)).filter((l): l is FlatLink => !!l);
  const next = typeof s.next_offset === "number" ? s.next_offset : null;
  if (next === null && s.more) throw new Error(`links of ${id}: the vault did not list them all`);
  return { links, next };
}

/** The rest of one note's links one way, from `offset` on. A note deleted meanwhile has none. */
export async function restOfLinks(send: SendGet, id: string, direction: "out" | "in", from: number): Promise<FlatLink[]> {
  const out: FlatLink[] = [];
  let offset = from;
  for (let i = 0; i < MAX_SLICES; i++) {
    const sp = new URLSearchParams({ include_content: "false", include_metadata: "false", include_links: linkSlice(direction, offset) });
    let resp: Response;
    try {
      resp = await send(`/notes/${encodeURIComponent(id)}?${sp}`);
    } catch (e) {
      if ((e as { status?: unknown } | null)?.status === 404) return out; // a client whose errors carry the status
      throw e;
    }
    if (resp.status === 404) return out;
    if (!resp.ok) throw new Error(`links of ${id}: the vault answered ${resp.status}`);
    const { links, next } = flatLinks(id, direction, ((await resp.json()) as Json | null)?.links);
    out.push(...links);
    if (next === null) return out;
    if (next <= offset) throw new Error(`links of ${id}: the vault's paging did not advance`);
    offset = next;
  }
  throw new Error(`links of ${id}: too many to read`);
}

/** Does this query ask for `include_links=true` in a shape this module reads (not the graph, not a 0.9 slice)? */
export function wantsFlatLinks(sp: URLSearchParams): boolean {
  const v = sp.get("include_links");
  return (v === "true" || v === "1") && sp.get("format") !== "graph" && !sp.has("aggregate");
}

/**
 * GET `path` (`/notes` or `/notes/<id>`) with `sp`, `include_links` included, from either vault version:
 * the same answer 0.7.x gives, every note carrying ALL its links, flat.
 *
 * An answer that is not ok is returned as it came. A failed follow-up read throws.
 * `key` names the vault (its API base); the version seen last is remembered, so a 0.9 vault
 * costs two reads per call (one per direction) and a 0.7.x vault still one.
 */
export async function fetchWithLinks(send: SendGet, key: string, path: string, sp: URLSearchParams): Promise<Response> {
  const withLinks = (value: string, lean: boolean) => {
    const q = new URLSearchParams(sp);
    q.set("include_links", value);
    if (lean) {
      q.set("include_content", "false");
      q.set("include_metadata", "false");
    }
    return `${path}?${q}`;
  };

  if (!sliced.has(key)) {
    const resp = await send(withLinks("true", false));
    if (!resp.ok) return resp;
    const text = await resp.text();
    const body = JSON.parse(text) as unknown;
    // 0.7.x (or no notes at all): the answer is already right, byte for byte.
    if (!notesOf(body).some((n) => isObject(n.links))) return new Response(text, { status: resp.status, headers: { "Content-Type": resp.headers.get("content-type") ?? "application/json" } });
    sliced.add(key);
  }

  const [outResp, inResp] = await Promise.all([send(withLinks(linkSlice("out"), false)), send(withLinks(linkSlice("in"), true))]);
  if (!outResp.ok || !inResp.ok) {
    const [bad, other] = outResp.ok ? [inResp, outResp] : [outResp, inResp];
    await other.body?.cancel().catch(() => {});
    return bad;
  }
  const [body, inBody] = (await Promise.all([outResp.json(), inResp.json()])) as [unknown, unknown];
  const notes = notesOf(body);
  if (notes.some((n) => !isSlice(n.links))) {
    // Not a 0.9 vault any more (a rollback): ask the old way.
    sliced.delete(key);
    return send(withLinks("true", false));
  }
  const inbound = new Map(notesOf(inBody).map((n) => [n.id as string, n.links]));
  const todo: Array<() => Promise<void>> = [];
  for (const n of notes) {
    const id = n.id as string;
    const links: FlatLink[] = [];
    for (const direction of ["out", "in"] as const) {
      // The two reads are moments apart: a note the second one did not list is read on its own.
      const s = direction === "out" ? n.links : inbound.get(id);
      let next: number | null = 0;
      if (isSlice(s)) {
        const got = flatLinks(id, direction, s);
        links.push(...got.links);
        next = got.next;
      }
      if (next !== null) {
        const from = next;
        todo.push(async () => void links.push(...(await restOfLinks(send, id, direction, from))));
      }
    }
    n.links = links;
  }
  for (let i = 0; i < todo.length; i += PARALLEL) await Promise.all(todo.slice(i, i + PARALLEL).map((f) => f()));
  for (const n of notes) n.links = dedupe(n.links as FlatLink[]);
  return Response.json(body, { status: outResp.status });
}

/** Prism's own settings objects. Every writer reads the object, changes it and writes it back WHOLE
 *  against the revision it read. (Never add a field some writer sends in parts, such as a person's
 *  `channels`: the parts it leaves out would be lost.) */
export const WHOLE_OBJECT_FIELDS = ["prism_database", "prism_board", "prism_template_props"] as const;

/**
 * A PATCH body whose settings objects are stored exactly as sent.
 *
 * Vault 0.7.x replaced an object field whole; 0.9 merges objects at every depth, so what Prism took
 * OUT of its settings (a cleared template property, a board option) would silently stay.
 * `replace_fields` asks 0.9 for the old meaning; 0.7.x ignores it. A caller that names
 * `replace_fields` itself is left alone. Returns `body` when nothing applies.
 */
export function replaceObjectFields<T extends object>(body: T): T {
  const b = body as Json;
  const meta = b.metadata;
  if (!isObject(meta) || b.replace_fields !== undefined) return body;
  const fields = WHOLE_OBJECT_FIELDS.filter((k) => isObject(meta[k]));
  return fields.length ? { ...body, replace_fields: fields } : body;
}

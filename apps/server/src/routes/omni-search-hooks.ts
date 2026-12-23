/**
 * Semantic search for Omni (Hermes' omni-bridge `omni_semantic_search` tool). Mounted at
 * `/api/omni/hooks/search`, so it is behind the hook gate in routes/omni.ts: a loopback request with
 * the service token. Hermes reaches the vault only through Parachute, whose own vector index is empty
 * (agent repo docs/omni/linking-and-search-plan.md § 4), so this is how Omni's local models get
 * Prism's hybrid search (dense vectors + vault full-text, fused by RRF, rag/service.ts).
 *
 *  - `POST /semantic` `{query, limit?}` → `{results: [{id, path, title, snippet, score}]}`.
 *
 * It searches AS THE OMNI OWNER (OMNI's owner email, on the primary vault), through the same
 * permission filter as `GET /api/search/semantic` (`semanticCanRead`): a trashed note never
 * surfaces, and if the owner's role there is ever below admin, only notes they may view do. Read
 * only: it writes nothing, logs no query and no result.
 *
 * When the scope split (Work / Personal) is live, a Work-scoped turn must search as a Work-scoped
 * principal; this hook has no scope parameter yet and must not be offered to such a turn.
 */
import { Hono, type Context } from "hono";
import { readCapped } from "./actions";
import { omniConfig } from "../omni/config";
import { semanticSearch } from "../rag/service";
import { semanticCanRead } from "./rag";
import { grantsForUser, resolveVaultEntry } from "../db";
import { workspaceRole } from "../roles";
import type { Actor } from "../auth/actor";
import type { Note } from "../parachute";

export const omniSearchHooks = new Hono();

export const SEARCH_LIMITS = { defaultResults: 8, maxResults: 20, maxQueryChars: 1000, snippetChars: 280, titleChars: 200 } as const;

async function body(c: Context): Promise<Record<string, unknown> | null> {
  const text = await readCapped(c.req.raw, 16 * 1024);
  try {
    const value = text === null ? null : JSON.parse(text);
    return value && typeof value === "object" && !Array.isArray(value) ? value : null;
  } catch {
    return null;
  }
}

/** The Omni owner on the primary vault, resolved exactly as a session for that email would be. */
export function omniOwnerActor(): Actor {
  const email = omniConfig.ownerEmail();
  const vaultId = resolveVaultEntry(undefined).id;
  return { kind: "user", email, role: workspaceRole(email, vaultId), vaultId, grants: grantsForUser(email, vaultId) };
}

const text = (v: unknown): string | null => (typeof v === "string" && v.trim() ? v.trim() : null);

/** A display title: the note's own title / subject / name, else the last path segment, else its id. */
export function noteTitle(n: Note): string {
  const md = n.metadata ?? {};
  const t = text(md.title) ?? text(md.subject) ?? text(md.name) ?? text(n.path?.split("/").pop()) ?? n.id;
  return t.length > SEARCH_LIMITS.titleChars ? `${t.slice(0, SEARCH_LIMITS.titleChars - 1)}…` : t;
}

omniSearchHooks.post("/semantic", async (c) => {
  const b = await body(c);
  const query = typeof b?.query === "string" ? b.query.trim() : "";
  const limitIn = b?.limit ?? SEARCH_LIMITS.defaultResults;
  const extra = b ? Object.keys(b).filter((k) => k !== "query" && k !== "limit") : [];
  if (!b || !query || query.length > SEARCH_LIMITS.maxQueryChars || extra.length || typeof limitIn !== "number" || !Number.isInteger(limitIn) || limitIn < 1)
    return c.json({ error: "bad_request", detail: `query (1-${SEARCH_LIMITS.maxQueryChars} characters) is required; limit is a positive integer` }, 400);
  const limit = Math.min(limitIn, SEARCH_LIMITS.maxResults);
  const actor = omniOwnerActor();
  let hits;
  try {
    hits = await semanticSearch(query, limit, semanticCanRead(actor), actor.vaultId);
  } catch {
    return c.json({ error: "search_error" }, 502);
  }
  return c.json({
    results: hits.map((h) => ({
      id: h.note.id,
      path: h.note.path ?? null,
      title: noteTitle(h.note),
      snippet: h.snippet.slice(0, SEARCH_LIMITS.snippetChars),
      score: Math.round(h.score * 1e6) / 1e6,
    })),
  });
});

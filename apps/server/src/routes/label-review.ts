/**
 * Label review (docs/label-review.md), under /api/label-review. SERVER OWNER only, and a person:
 * an agent acting with the owner's account must not be able to approve a classifier's labels.
 */
import { randomUUID } from "node:crypto";
import { Hono, type Context } from "hono";
import { config } from "../config";
import { resolveActor, requestVia } from "../auth/actor";
import { resolveVaultEntry } from "../db";
import { vaultClient } from "../parachute";
import { actionOrigin, csrfRefusal } from "./actions";
import * as lr from "../label-review";

export const labelReview = new Hono();

const ownerOnly = (c: Context): Response | null => {
  const a = resolveActor(c);
  return a.kind === "user" && a.email === config.ownerEmail ? null : c.json({ error: "forbidden" }, 403);
};
const personOnly = (c: Context): Response | null =>
  ownerOnly(c) ?? csrfRefusal(c, requestVia(c)) ?? (actionOrigin(c).origin === "human" ? null : c.json({ error: "agent_origin_refused" }, 403));
const body = async (c: Context) => {
  const b = (await c.req.json().catch(() => null)) as unknown;
  return b && typeof b === "object" && !Array.isArray(b) ? (b as Record<string, unknown>) : null;
};
const bad = (c: Context, detail: string) => c.json({ error: "bad_request", detail }, 400);
const missing = (c: Context) => c.json({ error: "not_found" }, 404);
const down = (c: Context) => c.json({ error: "vault_unreachable", detail: "The vault did not answer. Try again." }, 502);
const priv = (c: Context) => c.header("Cache-Control", "private, no-store");

// Like clean-up: the server's own vault only, which is where classifiers write.
const entry = () => resolveVaultEntry();
const setOf = (c: Context) => lr.sets(entry().id).find((s) => s.id === c.req.param("id"));

async function status(c: Context) {
  const have = lr.sets(entry().id);
  const open = lr.SUGGESTED.filter((s) => !have.some((h) => h.id === s.id));
  const tags = open.length ? new Set((await vaultClient(entry().id).getTags()).filter((t) => t.count > 0).map((t) => t.tag)) : new Set<string>();
  priv(c);
  return c.json({ atOnce: lr.MAX_AT_ONCE, sets: have, suggestions: open.filter((s) => s.labels.every((l) => tags.has(l.tag))) });
}

labelReview.get("/status", async (c) => ownerOnly(c) ?? (await status(c).catch(() => down(c))));

labelReview.post("/sets", async (c) => {
  const denied = personOnly(c);
  if (denied) return denied;
  const b = await body(c);
  const def = lr.parseSet(b);
  if (typeof def === "string") return bad(c, def);
  const have = lr.sets(entry().id);
  if (have.length >= lr.MAX_SETS) return bad(c, `There can be ${lr.MAX_SETS} at most.`);
  const id = lr.SUGGESTED.some((s) => s.id === b!.id) && !have.some((s) => s.id === b!.id) ? (b!.id as string) : randomUUID();
  lr.saveSet(entry().id, { ...def, id });
  return c.json({ id }, 201);
});

labelReview.put("/sets/:id", async (c) => {
  const denied = personOnly(c);
  if (denied) return denied;
  const def = lr.parseSet(await body(c));
  const cur = setOf(c);
  if (!cur) return missing(c);
  if (typeof def === "string") return bad(c, def);
  lr.saveSet(entry().id, { ...def, id: cur.id });
  return c.json({ id: cur.id });
});

/** Stop reviewing. The labels stay on the notes. */
labelReview.delete("/sets/:id", (c) => {
  const denied = personOnly(c);
  if (denied) return denied;
  const cur = setOf(c);
  if (!cur) return missing(c);
  lr.deleteSet(entry().id, cur.id);
  return c.json({ id: cur.id });
});

/** One page of notes. A POST, so what is searched for stays out of addresses and logs. */
labelReview.post("/sets/:id/list", async (c) => {
  const denied = personOnly(c);
  if (denied) return denied;
  const b = (await body(c)) ?? {};
  const s = setOf(c);
  if (!s) return missing(c);
  if (!lr.VIEWS.includes(b.view as lr.View)) return bad(c, "view: check, recent, person or none");
  const label = b.label == null || b.label === "" ? null : b.label;
  if (label !== null && !s.labels.some((l) => l.tag === label)) return bad(c, "Unknown label.");
  try {
    priv(c);
    return c.json(await lr.list(entry(), s, {
      view: b.view as lr.View, label: label as string | null,
      folder: typeof b.folder === "string" ? b.folder.slice(0, 500) : null,
      q: typeof b.q === "string" ? b.q.slice(0, 200) : "",
      sort: b.sort === "unsure" || b.sort === "new" ? b.sort : "sure",
      offset: Math.max(0, Math.trunc(Number(b.offset ?? 0)) || 0), fresh: b.fresh === true,
    }));
  } catch {
    return down(c);
  }
});

const idOk = (v: unknown): v is string => typeof v === "string" && v.length > 0 && v.length <= 200;

labelReview.post("/sets/:id/decide", async (c) => {
  const denied = personOnly(c);
  if (denied) return denied;
  const b = await body(c);
  const s = setOf(c);
  if (!s) return missing(c);
  const items = b?.items as Array<{ id: string; seen: string[] }> | undefined;
  if (!Array.isArray(items) || !items.length || items.length > lr.MAX_AT_ONCE
    || items.some((i) => !idOk(i?.id) || !Array.isArray(i.seen) || i.seen.some((t) => typeof t !== "string")) || new Set(items.map((i) => i.id)).size !== items.length) return bad(c, `Choose 1 to ${lr.MAX_AT_ONCE} notes.`);
  if (b!.label !== null && !s.labels.some((l) => l.tag === b!.label)) return bad(c, "Unknown label.");
  return c.json(await lr.decide(entry(), s, items, b!.label as string | null, config.ownerEmail));
});

labelReview.post("/sets/:id/undo", async (c) => {
  const denied = personOnly(c);
  if (denied) return denied;
  const b = await body(c);
  const s = setOf(c);
  if (!s) return missing(c);
  const ids = b?.ids;
  if (!Array.isArray(ids) || !ids.length || ids.length > lr.MAX_AT_ONCE || !ids.every(idOk)) return bad(c, `Choose 1 to ${lr.MAX_AT_ONCE} notes.`);
  return c.json(await lr.undo(entry(), s, [...new Set(ids)]));
});

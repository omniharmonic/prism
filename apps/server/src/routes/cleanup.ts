/**
 * Vault clean-up settings (docs/vault-cleanup.md), under /api/cleanup. SERVER OWNER only, and
 * every change needs a person: an agent acting with the owner's account can read the settings
 * but never write a rule, turn one on, start a run or stop one.
 */
import { randomUUID } from "node:crypto";
import { Hono, type Context } from "hono";
import { config } from "../config";
import { resolveActor, requestVia } from "../auth/actor";
import { resolveVaultEntry } from "../db";
import { vaultClient } from "../parachute";
import { actionOrigin, csrfRefusal } from "./actions";
import { CLEANUP_MAX_PER_NIGHT, CLEANUP_TRASH_DAYS, CleanupBusy, MAX_DAYS, MAX_RULES, activeRun, closeOrphanRuns, findMatches, parseRule, reservedTag, startCleanup, startRestore, stopRun, type Matches } from "../cleanup";
import * as store from "../cleanup-store";
import { pageTitle } from "@prism/core/pages";

export const cleanup = new Hono();
const PAGE = 100;
const PREVIEW_MS = 10 * 60_000;
const previews = new Map<string, { at: number; m: Omit<Matches, "notes"> }>();
export const resetCleanupRoutesForTests = (): void => previews.clear();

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
const busy = (c: Context) => c.json({ error: "cleanup_busy", detail: "Another clean-up is running." }, 409);
const reviewFirst = (c: Context) => c.json({ error: "review_first", detail: "Look at what this would remove first." }, 409);

// Clean-up works on the server's own vault only: that is where the jobs and the mail sync write.
const entry = () => resolveVaultEntry();
const ruleOf = (c: Context) => store.ruleById(entry().id, c.req.param("id") ?? "");
const runView = (r: store.RunRow) => ({ id: r.id, rule: r.rule_id, kind: r.kind, state: r.state, total: r.total, done: r.done, failed: r.failed, startedAt: r.started_at, finishedAt: r.finished_at, error: r.error });

function status() {
  const vaultId = entry().id;
  closeOrphanRuns(vaultId);
  const inTrash = new Map<string, number>();
  for (const r of store.ledgerRows(vaultId)) inTrash.set(r.rule_id, (inTrash.get(r.rule_id) ?? 0) + 1);
  const rules = store.rules(vaultId);
  return {
    trashDays: CLEANUP_TRASH_DAYS,
    maxPerNight: CLEANUP_MAX_PER_NIGHT,
    maxDays: MAX_DAYS,
    running: activeRun() ? runView(activeRun()!) : null,
    rules: rules.map(({ startedAt, ...r }) => {
      const last = store.lastRun(vaultId, r.id);
      return { ...r, started: !!startedAt, inTrash: inTrash.get(r.id) ?? 0, lastRun: last ? runView(last) : null };
    }),
    suggestions: store.SUGGESTED.filter((s) => !rules.some((r) => r.id === s.id)),
  };
}

/** Prism apps up to 0.9.4 ask here and know only the three first rules: they show that clean-up can't be loaded. */
cleanup.get("/", (c) => ownerOnly(c) ?? c.json({ error: "update_required", detail: "Update Prism to use clean-up." }, 410));

cleanup.get("/status", (c) => {
  const denied = ownerOnly(c);
  if (denied) return denied;
  c.header("Cache-Control", "private, no-store");
  return c.json(status());
});

/** Every tag a rule can be about, the most used first. */
cleanup.get("/tags", async (c) => {
  const denied = ownerOnly(c);
  if (denied) return denied;
  try {
    const tags = (await vaultClient(entry().id).getTags()).filter((t) => t.tag && t.count > 0 && !reservedTag(t.tag)).sort((a, b) => b.count - a.count || a.tag.localeCompare(b.tag));
    c.header("Cache-Control", "private, no-store");
    return c.json({ tags });
  } catch {
    return c.json({ error: "vault_unreachable", detail: "The vault did not answer. Try again." }, 502);
  }
});

/** What a rule, saved or not, would move: the count, why old notes are kept, and the notes, 100 at
 *  a time. Changes nothing, but it is what allows turning exactly this rule on. */
cleanup.post("/preview", async (c) => {
  const denied = personOnly(c);
  if (denied) return denied;
  const b = await body(c);
  const def = parseRule(b);
  if (typeof def === "string") return bad(c, def);
  const offset = Math.max(0, Math.trunc(Number(b!.offset ?? 0)) || 0);
  const key = `${entry().id}:${store.signature(def)}`;
  let p = previews.get(key);
  if (!p || offset === 0 || Date.now() - p.at > PREVIEW_MS) {
    try {
      const { notes: _notes, ...m } = await findMatches(entry(), def);
      previews.clear(); // one at a time: a listing can hold thousands of titles
      previews.set(key, (p = { at: Date.now(), m }));
    } catch {
      return c.json({ error: "vault_unreachable", detail: "The vault did not answer. Try again." }, 502);
    }
  }
  store.rememberReview(entry().id, def);
  c.header("Cache-Control", "private, no-store");
  return c.json({ count: p.m.count, kept: p.m.kept, otherTags: p.m.otherTags, offset, items: p.m.items.slice(offset, offset + PAGE), more: offset + PAGE < p.m.count });
});

/** A new rule. `id` may name a suggestion, which then leaves the list of suggestions. */
cleanup.post("/rules", async (c) => {
  const denied = personOnly(c);
  if (denied) return denied;
  const b = await body(c);
  const def = parseRule(b);
  if (typeof def === "string") return bad(c, def);
  const rules = store.rules(entry().id);
  if (rules.length >= MAX_RULES) return bad(c, `There can be ${MAX_RULES} rules at most.`);
  const enabled = b!.enabled === true;
  if (enabled && !store.isReviewed(entry().id, def)) return reviewFirst(c);
  const id = store.SUGGESTED.some((s) => s.id === b!.id) && !rules.some((r) => r.id === b!.id) ? (b!.id as string) : randomUUID();
  store.saveRule(entry().id, { ...def, id, enabled, startedAt: null }, config.ownerEmail);
  return c.json({ id, status: status() }, 201);
});

cleanup.put("/rules/:id", async (c) => {
  const denied = personOnly(c);
  if (denied) return denied;
  const b = await body(c);
  const cur = ruleOf(c); // after the last await: nothing may change between here and the write
  if (!cur) return missing(c);
  const def = parseRule(b);
  if (typeof def === "string") return bad(c, def);
  if (typeof b!.enabled !== "boolean") return bad(c, "enabled: true or false");
  // Off and on again, or anything but another name, is a new decision: the first run is by hand again.
  const same = cur.enabled && b!.enabled && store.signature(cur) === store.signature(def);
  if (b!.enabled && !same && !store.isReviewed(entry().id, def)) return reviewFirst(c);
  store.saveRule(entry().id, { ...def, id: cur.id, enabled: b!.enabled, startedAt: same ? cur.startedAt : null }, config.ownerEmail);
  if (!b!.enabled) { store.forgetReview(entry().id, cur); store.forgetReview(entry().id, def); }
  const running = activeRun();
  // Off stops a run and any deleting; a changed rule stops a run that still works to the old one.
  if (running && !same && (running.kind === "purge" || (running.rule_id === cur.id && running.kind !== "restore"))) stopRun();
  return c.json(status());
});

/** Remove a rule. Not while it still has notes in the Trash: nobody could find them again. */
cleanup.delete("/rules/:id", (c) => {
  const denied = personOnly(c);
  if (denied) return denied;
  const rule = ruleOf(c);
  if (!rule) return missing(c);
  if (activeRun()?.rule_id === rule.id) return busy(c);
  if (store.ledgerRows(entry().id).some((r) => r.rule_id === rule.id)) return c.json({ error: "trash_not_empty", detail: "This rule still has notes in its Trash. Put them back, or leave the rule on until they are deleted." }, 409);
  store.deleteRule(entry().id, rule.id);
  store.forgetReview(entry().id, rule);
  return c.json(status());
});

cleanup.post("/rules/:id/run", (c) => {
  const denied = personOnly(c);
  if (denied) return denied;
  const rule = ruleOf(c);
  if (!rule) return missing(c);
  if (!rule.enabled) return c.json({ error: "rule_off", detail: "Turn this rule on first." }, 409);
  try {
    const { run, finished } = startCleanup(entry(), rule);
    // The nights take over only after a first run that went through: not one the owner stopped.
    void finished.then(() => {
      const now = store.ruleById(entry().id, rule.id);
      if (run.state === "done" && now?.enabled && !now.startedAt && store.signature(now) === store.signature(rule)) store.saveRule(entry().id, { ...now, startedAt: run.started_at }, config.ownerEmail);
    });
  } catch (e) {
    if (e instanceof CleanupBusy) return busy(c);
    throw e;
  }
  previews.clear();
  return c.json(status(), 202);
});

cleanup.post("/stop", (c) => {
  const denied = personOnly(c);
  if (denied) return denied;
  stopRun();
  return c.json(status());
});

/** The clean-up Trash of one rule, newest first. */
cleanup.get("/rules/:id/trash", (c) => {
  const denied = ownerOnly(c);
  if (denied) return denied;
  const rule = ruleOf(c);
  if (!rule) return missing(c);
  const offset = Math.max(0, Math.trunc(Number(c.req.query("offset") ?? 0)) || 0);
  const rows = store.ledgerRows(entry().id).filter((r) => r.rule_id === rule.id).reverse();
  c.header("Cache-Control", "private, no-store");
  return c.json({ count: rows.length, offset, items: rows.slice(offset, offset + PAGE).map((r) => ({ id: r.note_id, path: r.path ?? "", title: pageTitle(r.path), at: r.trashed_at })), more: offset + PAGE < rows.length });
});

/** Take back one note (`noteId`) or everything a rule has in the Trash (`rule`). */
cleanup.post("/restore", async (c) => {
  const denied = personOnly(c);
  if (denied) return denied;
  const b = await body(c);
  const vaultId = entry().id;
  const rows = typeof b?.noteId === "string" ? [store.ledgerRow(vaultId, b.noteId)].filter((r) => !!r)
    : typeof b?.rule === "string" ? store.ledgerRows(vaultId).filter((r) => r.rule_id === b.rule) : null;
  if (!rows) return bad(c, "noteId or rule");
  if (!rows.length) return missing(c);
  try {
    const { finished } = startRestore(entry(), rows);
    if (rows.length === 1) await finished; // one note: answer when it is back
  } catch (e) {
    if (e instanceof CleanupBusy) return busy(c);
    throw e;
  }
  previews.clear();
  return c.json(status(), rows.length === 1 ? 200 : 202);
});

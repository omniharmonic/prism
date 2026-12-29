/**
 * Label review (docs/label-review.md): a person checks the labels a classifier put on notes. A
 * "set" names the labels that exclude each other (tags) and the word its properties start with;
 * for the prefix `scope` those are `scope_by`, `scope_confidence`, `scope_at` and `scope_review`.
 * The owner makes the sets; Prism ships no classifier and knows no label by itself.
 *
 *  - a decision is one compare-and-set write per note, on the labels the person was looking at;
 *  - what a fixed rule decided (`<prefix>_by: "rule"`) is changed one note at a time;
 *  - what was there before is kept, so every decision can be taken back.
 */
import { TRASH_TAG, isTrashed, pageTitle } from "@prism/core/pages";
import type { VaultEntry } from "./config";
import { db } from "./db";
import { reservedTag } from "./cleanup";
import { VaultConflictError, VaultError, vaultClient, type Note } from "./parachute";
import { ensureTree, treeUpsertNote } from "./tree";

export interface LabelSet { id: string; name: string; prefix: string; labels: Array<{ tag: string; name: string }> }

export const MAX_SETS = 10;
export const MAX_AT_ONCE = 50;
/** `<prefix>_by` when a person decided, and when a fixed rule did. */
export const BY_PERSON = "person";
export const BY_RULE = "rule";
const TTL_MS = 10 * 60_000;

db.exec(`
  CREATE TABLE IF NOT EXISTS label_sets (
    vault_id TEXT NOT NULL,
    set_id TEXT NOT NULL,
    definition TEXT NOT NULL,       -- LabelSet without its id
    created_at INTEGER NOT NULL,
    PRIMARY KEY (vault_id, set_id)
  );
  -- The last decision a person took on a note, and what was there before it.
  CREATE TABLE IF NOT EXISTS label_decisions (
    vault_id TEXT NOT NULL,
    set_id TEXT NOT NULL,
    note_id TEXT NOT NULL,
    before TEXT NOT NULL,           -- { tags, metadata }
    label TEXT NOT NULL,
    decided_at TEXT NOT NULL,
    decided_by TEXT NOT NULL,
    PRIMARY KEY (vault_id, set_id, note_id)
  );
`);

// ── sets ────────────────────────────────────────────────────────────────────

export function sets(vaultId: string): LabelSet[] {
  return (db.prepare("SELECT set_id, definition FROM label_sets WHERE vault_id = ? ORDER BY created_at, rowid").all(vaultId) as Array<{ set_id: string; definition: string }>)
    .map((r) => ({ ...(JSON.parse(r.definition) as Omit<LabelSet, "id">), id: r.set_id }));
}
export function saveSet(vaultId: string, { id, ...def }: LabelSet): void {
  db.prepare("INSERT INTO label_sets (vault_id, set_id, definition, created_at) VALUES (?, ?, ?, ?) ON CONFLICT (vault_id, set_id) DO UPDATE SET definition = excluded.definition").run(vaultId, id, JSON.stringify(def), Date.now());
  forget(vaultId, id);
}
export function deleteSet(vaultId: string, id: string): void {
  db.prepare("DELETE FROM label_sets WHERE vault_id = ? AND set_id = ?").run(vaultId, id);
  db.prepare("DELETE FROM label_decisions WHERE vault_id = ? AND set_id = ?").run(vaultId, id);
  forget(vaultId, id);
}

// ── what a classifier left in the vault ─────────────────────────────────────

const MAX_TRIED = 12;
const PROBE = 5;
const found = new Map<string, { at: number; sets: Promise<LabelSet[]> }>();
/**
 * Label sets nobody told Prism about: 2 to 5 tags that begin alike (`mood-calm`, `mood-loud`) on notes
 * that carry a classifier's property of that name (`mood_by`). Only the most used are tried. Throws
 * when the vault does not answer.
 */
export function foundSets(entry: VaultEntry): Promise<LabelSet[]> {
  const have = found.get(entry.id);
  if (have && Date.now() - have.at < TTL_MS) return have.sets;
  const next = { at: Date.now(), sets: findSets(entry) };
  found.set(entry.id, next);
  next.sets.catch(() => { if (found.get(entry.id) === next) found.delete(entry.id); });
  return next.sets;
}
async function findSets(entry: VaultEntry): Promise<LabelSet[]> {
  const vault = vaultClient(entry.id);
  const groups = new Map<string, Array<{ tag: string; rest: string; count: number }>>();
  for (const { tag, count } of await vault.getTags()) {
    const m = /^([a-z][a-z0-9]{0,29})[-_/](.+)$/.exec(tag);
    if (m && count > 0 && !reservedTag(tag)) groups.set(m[1]!, [...(groups.get(m[1]!) ?? []), { tag, rest: m[2]!, count }]);
  }
  const uses = (g: Array<{ count: number }>) => g.reduce((n, t) => n + t.count, 0);
  const tries = [...groups].filter(([, g]) => g.length >= 2 && g.length <= 5).sort((a, b) => uses(b[1]) - uses(a[1])).slice(0, MAX_TRIED);
  const nice = (w: string) => { const t = w.replace(/[-_/]+/g, " "); return t.charAt(0).toUpperCase() + t.slice(1); };
  const out = await Promise.all(tries.map(async ([prefix, g]) => {
    g.sort((a, b) => b.count - a.count);
    for (const { tag } of g) {
      const some = await vault.listNotes({ tags: [tag], limit: PROBE, includeMetadata: [`${prefix}_by`] });
      if (!some.some((n) => typeof n.metadata?.[`${prefix}_by`] === "string")) continue;
      const labels = g.map((t) => ({ tag: t.tag, name: nice(t.rest).slice(0, 40) }));
      return { id: prefix, prefix, labels, name: labels.map((l, i) => (i ? l.name.charAt(0).toLowerCase() + l.name.slice(1) : l.name)).join(" or ").slice(0, 60) };
    }
    return null;
  }));
  return out.filter((s): s is LabelSet => !!s);
}
/** Every tag that is a classifier's or a reviewed label: it says what a note is about, not that it matters. */
export const labelTags = async (entry: VaultEntry): Promise<Set<string>> =>
  new Set([...sets(entry.id), ...(await foundSets(entry))].flatMap((s) => s.labels.map((l) => l.tag)));

const text = (v: unknown, max: number): string | null => (typeof v === "string" && v.trim() && v.trim().length <= max ? v.trim() : null);
/** A set as the owner wrote it, tidied, or what is wrong with it. */
export function parseSet(b: Record<string, unknown> | null): Omit<LabelSet, "id"> | string {
  const name = text(b?.name, 60);
  if (!b || !name) return "Give it a name of up to 60 characters.";
  if (!Array.isArray(b.labels) || b.labels.length < 2 || b.labels.length > 5) return "Choose 2 to 5 labels.";
  const labels: LabelSet["labels"] = [];
  for (const l of b.labels as unknown[]) {
    const o = (l && typeof l === "object" ? l : {}) as Record<string, unknown>;
    const tag = text(o.tag, 200)?.replace(/^#/, "");
    const label = text(o.name, 40);
    if (!tag || !label) return "Every label needs a tag and a name of up to 40 characters.";
    if (tag === TRASH_TAG || reservedTag(tag)) return `Prism uses the tag ${tag} itself, so it can’t be a label.`;
    if (labels.some((x) => x.tag === tag)) return `The tag ${tag} is there twice.`;
    labels.push({ tag, name: label });
  }
  const prefix = typeof b.prefix === "string" ? b.prefix.trim() : "";
  if (!/^[a-z][a-z0-9_]{0,29}$/.test(prefix) || /^(prism|gov|governance)(_|$)/.test(prefix)) return "The property prefix must be lower-case letters, digits and _, for example scope.";
  return { name, prefix, labels };
}

// ── what is labelled how ────────────────────────────────────────────────────

export interface LabelRow {
  id: string; path: string; title: string; from: string | null;
  /** The set's labels on the note: normally one; none when unlabelled; more is a contradiction. */
  labels: string[];
  by: string | null; confidence: number | null; at: string | null; review: boolean;
}
const keysOf = (s: LabelSet) => ({ by: `${s.prefix}_by`, confidence: `${s.prefix}_confidence`, at: `${s.prefix}_at`, review: `${s.prefix}_review` });
const str = (v: unknown): string | null => (typeof v === "string" && v ? v : null);
const labelsOn = (s: LabelSet, tags: string[] | null | undefined) => s.labels.map((l) => l.tag).filter((t) => tags?.includes(t));

export function rowOf(s: LabelSet, n: Note): LabelRow {
  const m = n.metadata ?? {};
  const k = keysOf(s);
  const c = m[k.confidence];
  return {
    id: n.id, path: n.path ?? "", title: str(m.subject) ?? str(m.title) ?? pageTitle(n.path ?? n.id), from: str(m.from),
    labels: labelsOn(s, n.tags), by: str(m[k.by]), confidence: typeof c === "number" && c >= 0 && c <= 1 ? c : null, at: str(m[k.at]), review: m[k.review] === true,
  };
}

interface Index { at: number; rows: Map<string, LabelRow> }
const indexes = new Map<string, Promise<Index>>();
const forget = (vaultId: string, id: string) => void indexes.delete(`${vaultId}:${id}`);
export const resetLabelReviewForTests = (): void => { indexes.clear(); found.clear(); db.exec("DELETE FROM label_sets; DELETE FROM label_decisions;"); };

/** Every labelled note, without its body. Read once, then kept in step with the decisions taken here. */
async function indexFor(entry: VaultEntry, s: LabelSet, fresh: boolean): Promise<Index> {
  const key = `${entry.id}:${s.id}`;
  const have = indexes.get(key);
  if (have) {
    const got = await have.catch(() => null);
    if (got && !fresh && Date.now() - got.at < TTL_MS) return got;
    // Somebody else may have started a newer one while this waited.
    if (indexes.get(key) !== have && indexes.has(key)) return indexes.get(key)!;
  }
  const next = (async (): Promise<Index> => {
    const rows = new Map<string, LabelRow>();
    const includeMetadata = [...Object.values(keysOf(s)), "subject", "title", "from"];
    for (const l of s.labels) for (const n of await vaultClient(entry.id).listNotes({ tags: [l.tag], includeMetadata })) if (!isTrashed(n)) rows.set(n.id, rowOf(s, n));
    return { at: Date.now(), rows };
  })();
  indexes.set(key, next);
  next.catch(() => { if (indexes.get(key) === next) indexes.delete(key); });
  return next;
}

export type View = "check" | "recent" | "person" | "none";
export const VIEWS: readonly View[] = ["check", "recent", "person", "none"];
export interface Query { view: View; label: string | null; folder: string | null; q: string; sort: "sure" | "unsure" | "new"; offset: number; fresh: boolean }
export interface Listing { counts: Record<View, number>; count: number; offset: number; more: boolean; folders: Array<{ folder: string; count: number }>; items: LabelRow[] }

const inView: Record<View, (r: LabelRow) => boolean> = {
  check: (r) => r.labels.length > 1 || (r.labels.length === 1 && r.review && r.by !== BY_PERSON),
  recent: (r) => r.labels.length > 0 && r.by !== BY_PERSON,
  person: (r) => r.labels.length > 0 && r.by === BY_PERSON,
  none: (r) => r.labels.length === 0,
};
/** The first two folders: `vault/messages/email/x` is in `vault/messages`. */
const folderOf = (path: string) => path.split("/").slice(0, -1).slice(0, 2).join("/");

export async function list(entry: VaultEntry, s: LabelSet, q: Query): Promise<Listing> {
  const { rows } = await indexFor(entry, s, q.fresh);
  const all = [...rows.values()];
  // Without a label a note is not in that index: the sidebar's own list knows it.
  for (const r of (await ensureTree(entry)).rows()) {
    if (!isTrashed(r) && !rows.has(r.id) && !labelsOn(s, r.tags).length) all.push({ id: r.id, path: r.path ?? "", title: pageTitle(r.path ?? r.id), from: null, labels: [], by: null, confidence: null, at: null, review: false });
  }
  const counts = { check: 0, recent: 0, person: 0, none: 0 };
  for (const r of all) for (const v of VIEWS) if (inView[v](r)) counts[v]++;
  const words = q.q.toLowerCase().split(/\s+/).filter(Boolean);
  const found = all.filter((r) => {
    if (!inView[q.view](r) || (q.label && !r.labels.includes(q.label))) return false;
    if (!words.length) return true;
    const hay = `${r.title}\n${r.path}\n${r.from ?? ""}`.toLowerCase();
    return words.every((w) => hay.includes(w));
  });
  const folders = new Map<string, number>();
  for (const r of found) { const f = folderOf(r.path); folders.set(f, (folders.get(f) ?? 0) + 1); }
  const hits = q.folder === null ? found : found.filter((r) => folderOf(r.path) === q.folder);
  const newest = (a: LabelRow, b: LabelRow) => (b.at ?? "").localeCompare(a.at ?? "") || a.id.localeCompare(b.id);
  const sure = (r: LabelRow, none: number) => (r.labels.length > 1 ? 2 : r.confidence ?? none);
  hits.sort(q.view !== "check" || q.sort === "new" ? newest
    : q.sort === "sure" ? (a, b) => sure(b, -1) - sure(a, -1) || newest(a, b)
    : (a, b) => (a.labels.length > 1 ? -1 : a.confidence ?? 2) - (b.labels.length > 1 ? -1 : b.confidence ?? 2) || newest(a, b));
  return {
    counts, count: hits.length, offset: q.offset, more: q.offset + MAX_AT_ONCE < hits.length,
    folders: [...folders].map(([folder, count]) => ({ folder, count })).sort((a, b) => b.count - a.count || a.folder.localeCompare(b.folder)),
    items: hits.slice(q.offset, q.offset + MAX_AT_ONCE),
  };
}

// ── deciding ────────────────────────────────────────────────────────────────

/** `changed`: no longer what the person saw. `rule`: a fixed rule decided it, so not in bulk. */
export type Skip = "changed" | "gone" | "rule" | "failed";
export interface Outcome { rows: LabelRow[]; skipped: Array<{ id: string; why: Skip }> }

const same = (a: string[], b: string[]) => a.length === b.length && a.every((x) => b.includes(x));

async function each<T extends { id: string }>(items: T[], work: (i: T) => Promise<LabelRow | Skip>): Promise<Outcome> {
  const out: Outcome = { rows: [], skipped: [] };
  for (let i = 0; i < items.length; i += 5) {
    await Promise.all(items.slice(i, i + 5).map(async (item) => {
      const r = await work(item).catch((e): Skip => (e instanceof VaultConflictError ? "changed" : e instanceof VaultError && e.status === 404 ? "gone" : "failed"));
      if (typeof r === "string") out.skipped.push({ id: item.id, why: r }); else out.rows.push(r);
    }));
  }
  return out;
}
async function write(entry: VaultEntry, s: LabelSet, n: Note, metadata: Record<string, unknown>, want: string[]): Promise<LabelRow> {
  const on = labelsOn(s, n.tags);
  const add = want.filter((t) => !on.includes(t));
  const remove = on.filter((t) => !want.includes(t));
  const updated = await vaultClient(entry.id).updateNote(n.id, {
    metadata, ifUpdatedAt: n.updatedAt ?? n.createdAt,
    ...(add.length || remove.length ? { tags: { ...(add.length ? { add } : {}), ...(remove.length ? { remove } : {}) } } : {}),
  });
  treeUpsertNote(entry, updated);
  const row = rowOf(s, updated);
  (await indexes.get(`${entry.id}:${s.id}`)?.catch(() => null))?.rows.set(row.id, row);
  return row;
}

/** Set `label`, or with null say the label each note has is right. `seen` = the labels on screen. */
export function decide(entry: VaultEntry, s: LabelSet, items: Array<{ id: string; seen: string[] }>, label: string | null, who: string): Promise<Outcome> {
  const k = keysOf(s);
  return each(items, async ({ id, seen }) => {
    const n = await vaultClient(entry.id).getNote(id, { includeContent: false });
    if (isTrashed(n)) return "gone";
    const on = labelsOn(s, n.tags);
    if (!same(on, seen)) return "changed";
    const to = label ?? (on.length === 1 ? on[0]! : null);
    if (!to) return "changed"; // nothing, or a contradiction, cannot be "right as it is"
    const m = n.metadata ?? {};
    if (items.length > 1 && m[k.by] === BY_RULE && !same(on, [to])) return "rule";
    const at = new Date().toISOString();
    const before = { tags: on, metadata: Object.fromEntries(Object.values(k).map((x) => [x, m[x] ?? null])) };
    const row = await write(entry, s, n, { [k.by]: BY_PERSON, [k.confidence]: 1, [k.at]: at, [k.review]: false }, [to]);
    db.prepare("INSERT OR REPLACE INTO label_decisions (vault_id, set_id, note_id, before, label, decided_at, decided_by) VALUES (?, ?, ?, ?, ?, ?, ?)").run(entry.id, s.id, id, JSON.stringify(before), to, at, who);
    return row;
  });
}

/** Put back what was there before the last decision, where the note still carries that decision. */
export function undo(entry: VaultEntry, s: LabelSet, ids: string[]): Promise<Outcome> {
  const k = keysOf(s);
  return each(ids.map((id) => ({ id })), async ({ id }) => {
    const d = db.prepare("SELECT before, label, decided_at FROM label_decisions WHERE vault_id = ? AND set_id = ? AND note_id = ?").get(entry.id, s.id, id) as { before: string; label: string; decided_at: string } | undefined;
    if (!d) return "gone";
    const n = await vaultClient(entry.id).getNote(id, { includeContent: false });
    if (n.metadata?.[k.at] !== d.decided_at || !same(labelsOn(s, n.tags), [d.label])) return "changed";
    const before = JSON.parse(d.before) as { tags: string[]; metadata: Record<string, unknown> };
    // A label that has since left the set must not come back through an old decision.
    const row = await write(entry, s, n, before.metadata, before.tags.filter((t) => s.labels.some((l) => l.tag === t)));
    db.prepare("DELETE FROM label_decisions WHERE vault_id = ? AND set_id = ? AND note_id = ? AND decided_at = ?").run(entry.id, s.id, id, d.decided_at);
    return row;
  });
}

/**
 * Vault clean-up (docs/vault-cleanup.md): the owner's own rules ("notes tagged X, older than N
 * days") move old notes to a Trash of their own and delete them for good 30 days later. There is
 * no rule until the owner makes one, and a new rule is OFF until it is turned on.
 *
 * SAFETY, in order:
 *  - a rule can only be turned on exactly as the owner has just looked at its matches, and the
 *    nightly pass leaves it alone until its first run was started by hand;
 *  - `keepReason` decides per note and anything it does not recognise is KEPT: an unknown tag, a
 *    missing date, a link from another note, a conversation with an important message in it;
 *  - moving is a compare-and-set write on the version that was judged, so a note that changed
 *    meanwhile is left alone; it stays restorable, and what is taken back is never picked again;
 *  - deletion only ever looks at the clean-up ledger, needs the exact trash stamp, and judges the
 *    note again. Turning a rule off also stops its deletions.
 */
import { randomUUID } from "node:crypto";
import { LOCK_KEY, TEMPLATES_FOLDER, TRASH_META, TRASH_TAG, isTrashed, isUnder, pageTitle } from "@prism/core/pages";
import type { VaultEntry } from "./config";
import { db, deleteCollabSetAsideForNote, getWorkerCursor, listPublications, resolveVaultEntry, setWorkerCursor } from "./db";
import { pathInPrefix } from "./paths";
import { VaultConflictError, VaultError, vaultClient, type Note } from "./parachute";
import { ensureTree, treeRemoveNote, treeUpsertNote } from "./tree";
import { purgeAttachmentsForNote } from "./attachments";
import "./pages"; // page_preferences
import "./notifications"; // comment_participants
import { labelTags } from "./label-review";
import * as store from "./cleanup-store";
import type { CleanupRule, RuleDef } from "./cleanup-store";

const DAY = 86_400_000;
export const CLEANUP_TRASH_DAYS = 30;
export const CLEANUP_MAX_PER_NIGHT = 500;
export const FAILED_RECEIPT_DAYS = 90;

/** Mail younger than this is left alone whatever the rule says: the mail sync still looks at it. */
export const MAIL_MIN_DAYS = 14;
export const MAX_DAYS = 3650;
export const MAX_RULES = 50;

const MAIL_NOISE = ["email", "triaged", "low", "informational", "spam", "social"];
/** Notes Prism itself runs on, and chats, which go on in the same note for years: no rule may be about these, and they always keep a note. */
const RESERVED = new Set(["agent-skill", "agent-session", "person", "template", "dashboard", "message-thread", "message-archive"]);
export const reservedTag = (t: string): boolean => RESERVED.has(t) || /^(prism-|governance-|dashboard\/)/.test(t);

const words = (v: unknown, max: number): string[] | null => {
  if (!Array.isArray(v) || v.length > max || v.some((x) => typeof x !== "string")) return null;
  const out = [...new Set((v as string[]).map((x) => x.trim().replace(/^#/, "")).filter(Boolean))];
  return out.some((x) => x.length > 200) ? null : out;
};
/** A rule as the owner wrote it, tidied, or what is wrong with it. */
export function parseRule(b: Record<string, unknown> | null): RuleDef | string {
  const tags = words(b?.tags, 20);
  if (!b || !tags?.length) return "Choose at least one tag.";
  const reserved = tags.find(reservedTag);
  if (reserved) return `Prism needs notes tagged ${reserved}, so clean-up can’t remove them.`;
  if (!Number.isInteger(b.days) || (b.days as number) < 1 || (b.days as number) > MAX_DAYS) return `The age must be a whole number of days from 1 to ${MAX_DAYS}.`;
  const okTags = words(b.okTags ?? [], 200);
  if (!okTags || okTags.some(reservedTag)) return "The list of other tags is not valid.";
  if (b.folder != null && (typeof b.folder !== "string" || b.folder.length > 500)) return "The folder is not valid.";
  const folder = ((b.folder as string | null) ?? "").trim().replace(/^\/+|\/+$/g, "");
  if (b.name != null && (typeof b.name !== "string" || b.name.length > 100)) return "The name is too long.";
  return {
    name: ((b.name as string | null) ?? "").trim() || tags.join(", "),
    tags, match: b.match === "all" ? "all" : "any", folder: folder ? `${folder}/` : null, days: b.days as number,
    okTags: okTags.filter((t) => !tags.includes(t)), keepLinked: b.keepLinked !== false, keepProject: b.keepProject !== false,
  };
}
const META_DATES = ["completedAt", "startedAt", "lastMessageAt", "date"];
/** Often not a date at all ("no-deadline"), so only a readable one counts. */
const META_DUE = ["deadline", "due"];
const META_KEYS = ["type", "status", ...META_DATES, ...META_DUE, "threadId", "messageId", "subject", "projects", LOCK_KEY, ...Object.values(TRASH_META)];

export type KeepReason = "kept" | "tags" | "project" | "linked" | "favourite" | "shared" | "edited" | "commented" | "replied" | "thread" | "failed-recent" | "no-date" | "recent-mail" | "open-task" | "subpages" | "locked" | "template";

/** What people did with notes, from Prism's own tables. Read once per listing. */
export interface Protections {
  kept: Set<string>; favourites: Set<string>; edited: Set<string>; commented: Set<string>; replied: Set<string>;
  sharedNotes: Set<string>; sharedTags: Set<string>; sharedPaths: string[];
  /** Current paths of pages shared WITH their sub-pages (the share dialog's default). */
  sharedPages: string[];
  /** Paths (lower case) that have a page below them: moving one would leave its sub-pages behind. */
  parents: Set<string>;
  /** A classifier's labels (label-review.ts): they sort a note, they do not say that it matters. */
  labels: ReadonlySet<string>;
}
/** Throws when anything cannot be read: a run that does not know what is protected must not go on. */
export async function loadProtections(entry: VaultEntry): Promise<Protections> {
  const vaultId = entry.id;
  const ids = (sql: string, ...args: unknown[]) => new Set((db.prepare(sql).all(...args) as Array<{ v: string }>).map((r) => r.v));
  const favourites = new Set<string>();
  for (const { data } of db.prepare("SELECT data FROM page_preferences WHERE vault_id = ?").all(vaultId) as Array<{ data: string }>) {
    // An unreadable row must stop the run, not silently drop someone's favourites.
    for (const id of (JSON.parse(data) as { favorites?: string[] }).favorites ?? []) favourites.add(id);
  }
  const shared = (type: string) => ids("SELECT resource AS v FROM grants WHERE resource_type = ? UNION SELECT resource FROM capabilities WHERE resource_type = ?", type, type);
  const pubs = listPublications();
  const pageIds = shared("page");
  const sharedPages: string[] = [];
  for (const id of pageIds) {
    try {
      const n = await vaultClient(vaultId).getNote(id, { includeContent: false });
      if (n.path) sharedPages.push(n.path);
    } catch (e) {
      if (!(e instanceof VaultError && e.status === 404)) throw e; // gone (or another vault's page): it covers nothing here
    }
  }
  const parents = new Set<string>();
  for (const row of (await ensureTree(entry)).rows()) {
    if (!row.path || isTrashed(row)) continue;
    for (let p = row.path.toLowerCase(), i = p.lastIndexOf("/"); i > 0; i = p.lastIndexOf("/")) parents.add((p = p.slice(0, i)));
  }
  return {
    parents,
    labels: await labelTags(entry),
    kept: store.keptIds(vaultId),
    favourites,
    // A saved live document exists only for a note somebody typed in.
    edited: ids("SELECT name AS v FROM collab_docs WHERE vault_id = ? UNION SELECT name FROM collab_unsaved WHERE vault_id = ?", vaultId, vaultId),
    commented: ids("SELECT note_id AS v FROM comment_participants WHERE vault_id = ?", vaultId),
    replied: ids("SELECT m.note_id AS v FROM comms_email_messages m WHERE EXISTS (SELECT 1 FROM comms_email_sent s WHERE s.conversation_id = m.conversation_id) OR EXISTS (SELECT 1 FROM comms_email_messages o WHERE o.conversation_id = m.conversation_id AND o.is_self = 1)"),
    sharedNotes: new Set([...shared("note"), ...pageIds, ...ids("SELECT local_id AS v FROM federated_notes")]),
    sharedPages,
    sharedTags: new Set([...shared("tag"), ...pubs.filter((p) => p.resource_type === "tag").map((p) => p.resource)]),
    sharedPaths: [...shared("path"), ...pubs.filter((p) => p.resource_type === "path").map((p) => p.resource)],
  };
}

const ms = (v: unknown): number => {
  if (typeof v === "number") return v;
  if (typeof v !== "string" || !v) return NaN;
  return /^\d{12,}$/.test(v) ? Number(v) : Date.parse(v);
};
/** The note's age is counted from the NEWEST of its own dates and its creation, so a late import is
 *  not "old". Null when its own date cannot be read, its creation is unknown, or it is a kind of
 *  note (mail, a job's receipt) that always has a date and this one has none. */
export function noteTime(n: Note): number | null {
  const m = n.metadata ?? {};
  const own = META_DATES.filter((k) => k in m).map((k) => ms(m[k]));
  const read = [...own, ...META_DUE.map((k) => ms(m[k]))].filter(Number.isFinite);
  const created = ms(n.createdAt);
  return !Number.isFinite(created) || ((own.length > 0 || n.tags?.includes("email") || n.tags?.includes("agent-dispatch")) && !own.some(Number.isFinite)) ? null : Math.max(created, ...read);
}

/** Is this one of the notes the rule is about at all (place and tags)? Age comes after. */
export const inRule = (rule: RuleDef, n: Note): boolean =>
  !!n.path && (!rule.folder || n.path.startsWith(rule.folder)) && (rule.match === "all" ? rule.tags.every((t) => n.tags?.includes(t)) : rule.tags.some((t) => n.tags?.includes(t)));

/** The tags on a note that protect it from this rule. */
export const protectingTags = (rule: RuleDef, n: Note, labels: ReadonlySet<string>): string[] =>
  (n.tags ?? []).filter((t) => t !== TRASH_TAG && !labels.has(t) && !rule.tags.includes(t) && !rule.okTags.includes(t));

const CLOSED_TASK = new Set(["completed", "complete", "done", "resolved", "cancelled", "canceled", "archived", "closed"]);

/** Why the rule must leave this note alone, or null. `links` must be hydrated on the note. */
export function keepReason(rule: RuleDef, n: Note, p: Protections, now: number, importantThreads: ReadonlySet<string> = new Set()): KeepReason | null {
  const tags = (n.tags ?? []).filter((t) => t !== TRASH_TAG);
  const m = n.metadata ?? {};
  if (p.kept.has(n.id)) return "kept";
  const time = noteTime(n);
  if (time === null) return "no-date";
  if (m[LOCK_KEY]) return "locked";
  if (n.path?.split("/").at(-2) === TEMPLATES_FOLDER) return "template"; // a database's row template
  if (protectingTags(rule, n, p.labels).length) return "tags";
  if (tags.includes("task") && !CLOSED_TASK.has(String(m.status ?? "").toLowerCase())) return "open-task";
  if (tags.includes("email") && now - time < MAIL_MIN_DAYS * DAY) return "recent-mail";
  if (n.path && p.parents.has(n.path.toLowerCase())) return "subpages";
  if (rule.keepProject && (Array.isArray(m.projects) ? m.projects.length : m.projects)) return "project";
  if (tags.includes("agent-dispatch") && m.status !== "completed" && now - time < FAILED_RECEIPT_DAYS * DAY) return "failed-recent";
  if (rule.keepLinked && (!n.links || n.links.some((l) => l.targetId === n.id && l.sourceId !== n.id))) return "linked"; // links not read = not judged = kept
  if (p.favourites.has(n.id)) return "favourite";
  if (p.sharedNotes.has(n.id) || tags.some((t) => p.sharedTags.has(t)) || p.sharedPaths.some((x) => pathInPrefix(n.path, x)) || p.sharedPages.some((x) => isUnder(n.path, x))) return "shared";
  if (p.edited.has(n.id)) return "edited";
  if (p.commented.has(n.id)) return "commented";
  if (p.replied.has(n.id)) return "replied";
  if (typeof m.threadId === "string" && importantThreads.has(m.threadId)) return "thread";
  return null;
}

export interface MatchItem { id: string; path: string; title: string; at: string }
export interface Matches {
  days: number; count: number;
  kept: Partial<Record<KeepReason, number>>;
  /** Tags that protect old notes this rule would otherwise look at, and how many each protects. */
  otherTags: Record<string, number>;
  notes: Note[]; items: MatchItem[];
}

/** Conversations holding a message that matters (any tag that is neither the rule's nor mail noise). */
export function importantThreadsOf(rule: RuleDef, listed: Note[], labels: ReadonlySet<string>): Set<string> {
  const out = new Set<string>();
  for (const n of listed) {
    const t = n.metadata?.threadId;
    if (typeof t === "string" && !out.has(t) && protectingTags(rule, n, labels).some((x) => !MAIL_NOISE.includes(x))) out.add(t);
  }
  return out;
}
interface Listing { notes: Note[]; threads: Set<string> }
async function listFor(entry: VaultEntry, rule: RuleDef): Promise<Listing> {
  const vc = vaultClient(entry.id);
  const opts = { ...(rule.folder ? { pathPrefix: rule.folder } : {}), includeMetadata: META_KEYS, includeLinks: true };
  const byId = new Map<string, Note>();
  // Several tags in one query mean "all of them" to the vault, so "any" is one query each.
  for (const tags of rule.match === "all" ? [rule.tags] : rule.tags.map((t) => [t])) for (const n of await vc.listNotes({ ...opts, tags })) byId.set(n.id, n);
  const notes = [...byId.values()];
  // The rest of a conversation may carry other tags or sit elsewhere: read all mail for that.
  const mail = notes.some((n) => typeof n.metadata?.threadId === "string") ? await vc.listNotes({ tags: ["email"], includeMetadata: ["threadId"] }) : [];
  return { notes, threads: importantThreadsOf(rule, [...notes, ...mail], await labelTags(entry)) };
}

/** The notes a rule would move now, oldest first, and how many old ones it keeps and why. */
export function matchNotes(rule: RuleDef, { notes: listed, threads }: Listing, p: Protections, now: number): Matches {
  const kept: Matches["kept"] = {};
  const otherTags: Matches["otherTags"] = {};
  const hits: Array<{ n: Note; t: number }> = [];
  for (const n of listed) {
    if (isTrashed(n) || !inRule(rule, n)) continue;
    const t = noteTime(n);
    if (t !== null && now - t < rule.days * DAY) continue;
    const why = keepReason(rule, n, p, now, threads);
    if (!why) hits.push({ n, t: t! });
    else kept[why] = (kept[why] ?? 0) + 1;
    if (why === "tags") for (const x of protectingTags(rule, n, p.labels)) if (!reservedTag(x)) otherTags[x] = (otherTags[x] ?? 0) + 1;
  }
  hits.sort((a, b) => a.t - b.t || a.n.id.localeCompare(b.n.id));
  return {
    days: rule.days, count: hits.length, kept, otherTags, notes: hits.map((h) => h.n),
    items: hits.map(({ n, t }) => ({ id: n.id, path: n.path!, title: typeof n.metadata?.subject === "string" && n.metadata.subject ? n.metadata.subject : pageTitle(n.path!), at: new Date(t).toISOString() })),
  };
}

export async function findMatches(entry: VaultEntry, rule: RuleDef, now = Date.now()): Promise<Matches> {
  const listed = await listFor(entry, rule);
  return matchNotes(rule, listed, await loadProtections(entry), now);
}

// ── moving, taking back, deleting ───────────────────────────────────────────

let active: { run: store.RunRow; stop: boolean; finished: Promise<void> } | null = null;
export const activeRun = (): store.RunRow | null => active?.run ?? null;
export class CleanupBusy extends Error {}

/** Runs one at a time. A run the last process left behind is closed when the next one is read. */
function begin(entry: VaultEntry, ruleId: string, kind: store.RunRow["kind"], work: (run: store.RunRow, stopped: () => boolean) => Promise<void>): { run: store.RunRow; finished: Promise<void> } {
  if (active) throw new CleanupBusy("a clean-up is already running");
  closeOrphanRuns(entry.id);
  const run: store.RunRow = { id: randomUUID(), vault_id: entry.id, rule_id: ruleId, kind, state: "running", total: 0, done: 0, failed: 0, started_at: Date.now(), finished_at: null, error: null };
  store.saveRun(run);
  const me = { run, stop: false, finished: Promise.resolve() };
  active = me;
  me.finished = (async () => {
    try {
      await work(run, () => me.stop);
      run.state = me.stop ? "stopped" : "done";
    } catch (e) {
      run.state = "failed";
      run.error = e instanceof VaultError ? `the vault answered ${e.status}` : (e as Error).message;
      console.warn(`[cleanup] ${kind} ${ruleId} failed: ${run.error}`);
    } finally {
      run.finished_at = Date.now();
      store.saveRun(run);
      active = null;
      if (run.done || run.failed) console.log(`[cleanup] ${kind} ${ruleId}: ${run.done} of ${run.total} notes, ${run.failed} left alone`);
    }
  })();
  return me;
}
export function closeOrphanRuns(vaultId: string): void {
  if (active) return;
  for (const r of store.recentRuns(vaultId)) if (r.state === "running") store.saveRun({ ...r, state: "stopped", finished_at: Date.now() });
}
export function stopRun(): boolean {
  if (!active) return false;
  active.stop = true;
  return true;
}

/** Too many refusals in a row is a vault in trouble, not a few busy notes. */
const MAX_FAILURES_IN_A_ROW = 10;

async function trashAll(entry: VaultEntry, rule: CleanupRule, notes: Note[], run: store.RunRow, stopped: () => boolean): Promise<void> {
  const vc = vaultClient(entry.id);
  let inARow = 0;
  for (const n of notes) {
    if (stopped()) return;
    const at = new Date().toISOString();
    // Ledger first: a crash between the two writes leaves a row the purge drops, never a
    // trashed note nobody knows about.
    store.putLedger({ vault_id: entry.id, note_id: n.id, rule_id: rule.id, run_id: run.id, path: n.path, trashed_at: at });
    try {
      const updated = await vc.updateNote(n.id, {
        metadata: { [TRASH_META.at]: at, [TRASH_META.by]: "cleanup", [TRASH_META.root]: n.id, [TRASH_META.path]: n.path },
        tags: { add: [TRASH_TAG] },
        ifUpdatedAt: n.updatedAt ?? n.createdAt,
      });
      treeUpsertNote(entry, updated);
      run.done++;
      inARow = 0;
    } catch (e) {
      // Refused (changed meanwhile, or gone): nothing was written. Anything else (a timeout) may
      // have been, so the row stays and is checked against the note later.
      const refused = e instanceof VaultConflictError || (e instanceof VaultError && e.status === 404);
      if (refused) store.dropLedger(entry.id, n.id);
      run.failed++;
      if (!refused && ++inARow >= MAX_FAILURES_IN_A_ROW) throw e;
    }
    if ((run.done + run.failed) % 50 === 0) store.saveRun(run);
  }
}

/** A run the owner starts: everything the rule matches now. */
export function startCleanup(entry: VaultEntry, rule: CleanupRule): { run: store.RunRow; finished: Promise<void> } {
  return begin(entry, rule.id, "manual", async (run, stopped) => {
    const m = await findMatches(entry, rule);
    run.total = m.count;
    store.saveRun(run);
    await trashAll(entry, rule, m.notes, run, stopped);
  });
}

const ours = (n: Note, row: store.LedgerRow): boolean => n.id === row.note_id && isTrashed(n) && n.metadata?.[TRASH_META.at] === row.trashed_at;

/** Put notes back where they were; they are never picked up again. */
export function startRestore(entry: VaultEntry, rows: store.LedgerRow[]): { run: store.RunRow; finished: Promise<void> } {
  return begin(entry, rows[0]?.rule_id ?? "", "restore", async (run, stopped) => {
    run.total = rows.length;
    store.saveRun(run);
    const vc = vaultClient(entry.id);
    let inARow = 0;
    for (const row of rows) {
      if (stopped()) return;
      try {
        const n = await vc.getNote(row.note_id);
        if (ours(n, row)) {
          const updated = await vc.updateNote(n.id, {
            metadata: { [TRASH_META.at]: null, [TRASH_META.by]: null, [TRASH_META.root]: null, [TRASH_META.path]: null },
            tags: { remove: [TRASH_TAG] },
            ifUpdatedAt: n.updatedAt ?? n.createdAt,
          });
          treeUpsertNote(entry, updated);
        }
        store.keepNote(entry.id, row.note_id);
        run.done++;
        inARow = 0;
      } catch (e) {
        run.failed++;
        if (e instanceof VaultError && e.status === 404) store.dropLedger(entry.id, row.note_id);
        else if (++inARow >= MAX_FAILURES_IN_A_ROW) throw e;
      }
      if ((run.done + run.failed) % 50 === 0) store.saveRun(run);
    }
  });
}

/** On, and its first run by hand is done: only then do the nights move or delete anything for it. */
const isActive = (r: CleanupRule | null): r is CleanupRule => !!r?.enabled && !!r.startedAt;
/** Would the rule, as it is now, still take this note? Age too: a note in the Trash can get news. */
const stillTakes = (rule: RuleDef, n: Note, p: Protections, now: number, threads: ReadonlySet<string>): boolean =>
  inRule(rule, n) && !keepReason(rule, n, p, now, threads) && now - noteTime(n)! >= rule.days * DAY;

export interface PurgeResult { deleted: number; held: number; failed: number }
/**
 * Delete for good what has been in the clean-up Trash for 30 days, for rules that are on and
 * started. Takes
 * the same one-at-a-time lock as a restore: nothing is deleted while it is being taken back.
 */
export async function purgeCleaned(entry: VaultEntry, now = Date.now(), budget = CLEANUP_MAX_PER_NIGHT): Promise<PurgeResult> {
  const out: PurgeResult = { deleted: 0, held: 0, failed: 0 };
  const due = store.ledgerRows(entry.id).some((r) => now - Date.parse(r.trashed_at) >= CLEANUP_TRASH_DAYS * DAY && isActive(store.ruleById(entry.id, r.rule_id)));
  if (!due) return out;
  await begin(entry, "", "purge", async (run, stopped) => {
    await purgeInto(out, entry, now, budget, stopped);
    Object.assign(run, { total: out.deleted + out.held + out.failed, done: out.deleted, failed: out.held + out.failed });
  }).finished;
  return out;
}
async function purgeInto(out: PurgeResult, entry: VaultEntry, now: number, budget: number, stopped: () => boolean): Promise<void> {
  const vc = vaultClient(entry.id);
  const p = await loadProtections(entry);
  // All the rule is about once more, so a conversation that became important since is seen, and notes
  // that must wait are set aside without using up the night's budget.
  const listings = new Map<string, { byId: Map<string, Note>; threads: Set<string> }>();
  for (const row of store.ledgerRows(entry.id)) {
    if (budget <= 0 || stopped()) break;
    const at = Date.parse(row.trashed_at);
    if (!Number.isFinite(at) || now - at < CLEANUP_TRASH_DAYS * DAY) continue;
    const rule = store.ruleById(entry.id, row.rule_id);
    if (!isActive(rule)) continue;
    const key = `${rule.id} ${store.signature(rule)}`;
    let listing = listings.get(key);
    if (!listing) {
      const listed = await listFor(entry, rule); // a failure ends the pass: nothing is deleted unjudged
      listing = { byId: new Map(listed.notes.map((n) => [n.id, n])), threads: listed.threads };
      listings.set(key, listing);
    }
    const seen = listing.byId.get(row.note_id);
    if (seen && ours(seen, row) && !stillTakes(rule, seen, p, now, listing.threads)) {
      out.held++; // something needs it now: it waits in the Trash for a person
      continue;
    }
    budget--;
    try {
      const n = await vc.getNote(row.note_id, { includeLinks: true });
      if (!ours(n, row)) {
        store.dropLedger(entry.id, row.note_id); // restored or changed another way: not ours any more
        continue;
      }
      if (!stillTakes(rule, n, p, now, listing.threads)) {
        out.held++;
        continue;
      }
      if (typeof n.metadata?.messageId === "string" && n.metadata.messageId) store.rememberDeletedMail(entry.id, n.metadata.messageId, now);
      await vc.deleteNote(n.id);
      treeRemoveNote(entry, n.id);
      store.dropLedger(entry.id, n.id);
      deleteCollabSetAsideForNote(entry.id, n.id);
      out.deleted++;
      await purgeAttachmentsForNote(entry.id, n.id, { noteGone: true }).catch(() => {});
    } catch (e) {
      if (e instanceof VaultError && e.status === 404) store.dropLedger(entry.id, row.note_id);
      else if (++out.failed >= MAX_FAILURES_IN_A_ROW) break;
    }
  }
}

// ── the nightly pass ────────────────────────────────────────────────────────

const CURSOR = "cleanup-nightly";
/** Between 22:00 and 02:00 local time (clear of the vault's own backup and maintenance), once a night. */
export function cleanupDue(now = new Date(), vaultId = resolveVaultEntry().id): boolean {
  const h = now.getHours();
  if ((h >= 2 && h < 22) || active) return false;
  const last = Number(getWorkerCursor(vaultId, CURSOR) ?? 0);
  return now.getTime() - last >= 12 * 3_600_000 && store.rules(vaultId).some(isActive);
}

export async function runCleanupNightly(now = Date.now(), entry = resolveVaultEntry()): Promise<void> {
  setWorkerCursor(entry.id, CURSOR, String(now)); // first: a failing night is retried tomorrow, not every tick
  let budget = CLEANUP_MAX_PER_NIGHT;
  for (const rule of store.rules(entry.id)) {
    if (!isActive(rule) || budget <= 0) continue;
    const { run, finished } = begin(entry, rule.id, "nightly", async (r, stopped) => {
      const m = await findMatches(entry, rule, now);
      // Read again after the listing: the owner may have turned the rule off or changed it meanwhile.
      const cur = store.ruleById(entry.id, rule.id);
      if (!cur?.enabled || !cur.startedAt || store.signature(cur) !== store.signature(rule)) return;
      const notes = m.notes.slice(0, budget);
      r.total = notes.length;
      await trashAll(entry, rule, notes, r, stopped);
    });
    await finished;
    budget -= run.done;
  }
  await purgeCleaned(entry, now);
}

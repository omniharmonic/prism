/**
 * Vault clean-up storage (docs/vault-cleanup.md): the rules' settings, the ledger of notes a
 * rule moved to the clean-up Trash, the notes a person took back, and the mail that was deleted.
 * Tables and row access only (no vault, no policy), so `pages.ts` and the mail ingest can read
 * it without importing the worker.
 */
import { createHash } from "node:crypto";
import { db } from "./db";

/** What a rule takes. Any tag, any age: the owner writes these (docs/vault-cleanup.md). */
export interface RuleDef {
  name: string;
  tags: string[];
  /** A note must have one of the tags, or all of them. */
  match: "any" | "all";
  /** Only notes under this folder (ends in "/"), or null for the whole vault. */
  folder: string | null;
  days: number;
  /** Other tags that do not protect a note. Any tag not named here or in `tags` keeps it. */
  okTags: string[];
  keepLinked: boolean;
  keepProject: boolean;
}

db.exec(`
  CREATE TABLE IF NOT EXISTS cleanup_rules (
    vault_id TEXT NOT NULL,
    rule_id TEXT NOT NULL,
    enabled INTEGER NOT NULL DEFAULT 0,
    days INTEGER NOT NULL,
    reviewed_days INTEGER,
    started_at INTEGER,             -- first run by hand; the nightly pass leaves the rule alone before it
    updated_at INTEGER NOT NULL,
    updated_by TEXT,
    PRIMARY KEY (vault_id, rule_id)
  );
  CREATE TABLE IF NOT EXISTS cleanup_runs (
    id TEXT PRIMARY KEY,
    vault_id TEXT NOT NULL,
    rule_id TEXT NOT NULL,
    kind TEXT NOT NULL,             -- 'manual' | 'nightly' | 'restore' | 'purge'
    state TEXT NOT NULL,            -- 'running' | 'done' | 'stopped' | 'failed'
    total INTEGER NOT NULL DEFAULT 0,
    done INTEGER NOT NULL DEFAULT 0,
    failed INTEGER NOT NULL DEFAULT 0,
    started_at INTEGER NOT NULL,
    finished_at INTEGER,
    error TEXT
  );
  CREATE INDEX IF NOT EXISTS cleanup_runs_started ON cleanup_runs(vault_id, started_at);
  -- The owner's own rules. (cleanup_rules held the three fixed ones of the first version.)
  CREATE TABLE IF NOT EXISTS cleanup_own_rules (
    vault_id TEXT NOT NULL,
    rule_id TEXT NOT NULL,
    enabled INTEGER NOT NULL DEFAULT 0,
    definition TEXT NOT NULL,       -- RuleDef
    started_at INTEGER,             -- first run by hand; the nightly pass leaves the rule alone before it
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    updated_by TEXT,
    PRIMARY KEY (vault_id, rule_id)
  );
  -- The owner looked at what exactly this rule (its signature) would take.
  CREATE TABLE IF NOT EXISTS cleanup_reviews (
    vault_id TEXT NOT NULL,
    signature TEXT NOT NULL,
    reviewed_at INTEGER NOT NULL,
    PRIMARY KEY (vault_id, signature)
  );
  -- One row per note a rule moved to the Trash. Only these are ever deleted by clean-up, and
  -- only while the note still carries this exact stamp.
  CREATE TABLE IF NOT EXISTS cleanup_ledger (
    vault_id TEXT NOT NULL,
    note_id TEXT NOT NULL,
    rule_id TEXT NOT NULL,
    run_id TEXT NOT NULL,
    path TEXT,
    trashed_at TEXT NOT NULL,
    PRIMARY KEY (vault_id, note_id)
  );
  CREATE INDEX IF NOT EXISTS cleanup_ledger_run ON cleanup_ledger(vault_id, run_id);
  -- A note someone took back is never picked up again.
  CREATE TABLE IF NOT EXISTS cleanup_kept (
    vault_id TEXT NOT NULL,
    note_id TEXT NOT NULL,
    kept_at INTEGER NOT NULL,
    PRIMARY KEY (vault_id, note_id)
  );
  -- Mail deleted for good, by a hash of its Message-ID: a wide re-sync must not bring it back.
  CREATE TABLE IF NOT EXISTS cleanup_deleted_mail (
    vault_id TEXT NOT NULL,
    message_sha TEXT NOT NULL,
    deleted_at INTEGER NOT NULL,
    PRIMARY KEY (vault_id, message_sha)
  );
`);

/** Ready-made rules to start from. The first version of clean-up had only these, by these ids. */
const MAIL = "vault/messages/email/";
export const SUGGESTED: ReadonlyArray<RuleDef & { id: string }> = [
  { id: "job-receipts", name: "Background job receipts", tags: ["agent-dispatch"], match: "any", folder: "vault/agent/dispatches/", days: 7, okTags: ["agent-output", "message-triage"], keepLinked: true, keepProject: true },
  { id: "email-low", name: "Low-importance email", tags: ["low"], match: "any", folder: MAIL, days: 30, okTags: ["email", "triaged", "spam", "social"], keepLinked: true, keepProject: true },
  { id: "email-informational", name: "Informational email", tags: ["informational"], match: "any", folder: MAIL, days: 90, okTags: ["email", "triaged", "low", "spam", "social"], keepLinked: true, keepProject: true },
];
/**
 * Rules of the first version become ordinary rules, still on, with their age, start and Trash. The
 * old row is switched off as it is copied, so going back to that version cleans nothing until
 * someone turns a rule on there, and what is turned on there counts when this version returns.
 */
export const adoptFirstRules = db.transaction((): void => {
  for (const { id, ...def } of SUGGESTED) {
    const old = db.prepare(
      `SELECT * FROM cleanup_rules r WHERE rule_id = ? AND (enabled = 1 OR (EXISTS (SELECT 1 FROM cleanup_ledger l WHERE l.vault_id = r.vault_id AND l.rule_id = r.rule_id)
         AND NOT EXISTS (SELECT 1 FROM cleanup_own_rules o WHERE o.vault_id = r.vault_id AND o.rule_id = r.rule_id)))`,
    ).all(id) as Array<{ vault_id: string; enabled: number; days: number; started_at: number | null; updated_at: number; updated_by: string | null }>;
    for (const r of old) {
      saveRule(r.vault_id, { ...def, days: r.days, id, enabled: !!r.enabled, startedAt: r.started_at }, r.updated_by, r.updated_at);
      db.prepare("UPDATE cleanup_rules SET enabled = 0 WHERE vault_id = ? AND rule_id = ?").run(r.vault_id, id);
    }
  }
});
export interface CleanupRule extends RuleDef { id: string; enabled: boolean; startedAt: number | null }
export interface RunRow { id: string; vault_id: string; rule_id: string; kind: "manual" | "nightly" | "restore" | "purge"; state: "running" | "done" | "stopped" | "failed"; total: number; done: number; failed: number; started_at: number; finished_at: number | null; error: string | null }
export interface LedgerRow { vault_id: string; note_id: string; rule_id: string; run_id: string; path: string | null; trashed_at: string }

interface RuleRow { rule_id: string; enabled: number; started_at: number | null; definition: string }
const toRule = (r: RuleRow): CleanupRule => ({ ...(JSON.parse(r.definition) as RuleDef), id: r.rule_id, enabled: !!r.enabled, startedAt: r.started_at });
/** In the order they were made. */
export const rules = (vaultId: string): CleanupRule[] =>
  (db.prepare("SELECT * FROM cleanup_own_rules WHERE vault_id = ? ORDER BY created_at, rowid").all(vaultId) as RuleRow[]).map(toRule);
export const ruleById = (vaultId: string, id: string): CleanupRule | null => {
  const r = db.prepare("SELECT * FROM cleanup_own_rules WHERE vault_id = ? AND rule_id = ?").get(vaultId, id) as RuleRow | undefined;
  return r ? toRule(r) : null;
};
export function saveRule(vaultId: string, { id, enabled, startedAt, ...def }: CleanupRule, by: string | null, now = Date.now()): void {
  db.prepare(
    `INSERT INTO cleanup_own_rules (vault_id, rule_id, enabled, definition, started_at, created_at, updated_at, updated_by) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(vault_id, rule_id) DO UPDATE SET enabled = excluded.enabled, definition = excluded.definition, started_at = excluded.started_at,
       updated_at = excluded.updated_at, updated_by = excluded.updated_by`,
  ).run(vaultId, id, enabled ? 1 : 0, JSON.stringify(def), startedAt, now, now, by);
}
export function deleteRule(vaultId: string, id: string): void {
  db.prepare("DELETE FROM cleanup_own_rules WHERE vault_id = ? AND rule_id = ?").run(vaultId, id);
}
adoptFirstRules();

/** Everything that decides which notes a rule takes: all of it but the name. */
export const signature = (d: RuleDef): string =>
  JSON.stringify([[...d.tags].sort(), d.tags.length > 1 ? d.match : "any", d.folder, d.days, [...d.okTags].sort(), d.keepLinked, d.keepProject]);
export function rememberReview(vaultId: string, d: RuleDef, now = Date.now()): void {
  db.prepare("INSERT OR REPLACE INTO cleanup_reviews (vault_id, signature, reviewed_at) VALUES (?, ?, ?)").run(vaultId, signature(d), now);
}
const REVIEW_MS = 24 * 3_600_000;
export const isReviewed = (vaultId: string, d: RuleDef, now = Date.now()): boolean => {
  const r = db.prepare("SELECT reviewed_at FROM cleanup_reviews WHERE vault_id = ? AND signature = ?").get(vaultId, signature(d)) as { reviewed_at: number } | undefined;
  return !!r && now - r.reviewed_at < REVIEW_MS;
};
export function forgetReview(vaultId: string, d: RuleDef): void {
  db.prepare("DELETE FROM cleanup_reviews WHERE vault_id = ? AND signature = ?").run(vaultId, signature(d));
}

export const runRow = (id: string): RunRow | null => (db.prepare("SELECT * FROM cleanup_runs WHERE id = ?").get(id) as RunRow | undefined) ?? null;
export const recentRuns = (vaultId: string, limit = 20): RunRow[] =>
  db.prepare("SELECT * FROM cleanup_runs WHERE vault_id = ? ORDER BY started_at DESC, rowid DESC LIMIT ?").all(vaultId, limit) as RunRow[];
/** The last finished clean-up of a rule (not a restore), however many runs of others came after. */
export const lastRun = (vaultId: string, ruleId: string): RunRow | null =>
  (db.prepare("SELECT * FROM cleanup_runs WHERE vault_id = ? AND rule_id = ? AND kind IN ('manual', 'nightly') AND state <> 'running' ORDER BY started_at DESC, rowid DESC LIMIT 1").get(vaultId, ruleId) as RunRow | undefined) ?? null;
export function saveRun(r: RunRow): void {
  db.prepare(
    `INSERT INTO cleanup_runs (id, vault_id, rule_id, kind, state, total, done, failed, started_at, finished_at, error)
     VALUES (@id, @vault_id, @rule_id, @kind, @state, @total, @done, @failed, @started_at, @finished_at, @error)
     ON CONFLICT(id) DO UPDATE SET state = excluded.state, total = excluded.total, done = excluded.done, failed = excluded.failed, finished_at = excluded.finished_at, error = excluded.error`,
  ).run(r);
}

export const ledgerRow = (vaultId: string, noteId: string): LedgerRow | null =>
  (db.prepare("SELECT * FROM cleanup_ledger WHERE vault_id = ? AND note_id = ?").get(vaultId, noteId) as LedgerRow | undefined) ?? null;
/** Oldest first: the purge order. */
export const ledgerRows = (vaultId: string, runId?: string): LedgerRow[] =>
  (runId
    ? db.prepare("SELECT * FROM cleanup_ledger WHERE vault_id = ? AND run_id = ? ORDER BY trashed_at, note_id").all(vaultId, runId)
    : db.prepare("SELECT * FROM cleanup_ledger WHERE vault_id = ? ORDER BY trashed_at, note_id").all(vaultId)) as LedgerRow[];
export function putLedger(r: LedgerRow): void {
  db.prepare("INSERT OR REPLACE INTO cleanup_ledger (vault_id, note_id, rule_id, run_id, path, trashed_at) VALUES (@vault_id, @note_id, @rule_id, @run_id, @path, @trashed_at)").run(r);
}
export function dropLedger(vaultId: string, noteId: string): void {
  db.prepare("DELETE FROM cleanup_ledger WHERE vault_id = ? AND note_id = ?").run(vaultId, noteId);
}
/** Notes in the clean-up Trash: the page Trash lists them nowhere (they have their own list). */
export const cleanedIds = (vaultId: string): Set<string> =>
  new Set((db.prepare("SELECT note_id FROM cleanup_ledger WHERE vault_id = ?").all(vaultId) as Array<{ note_id: string }>).map((r) => r.note_id));

/** Someone took this note back (here or through the page Trash): forget it and never pick it again. */
export function keepNote(vaultId: string, noteId: string, now = Date.now()): void {
  if (!ledgerRow(vaultId, noteId)) return;
  db.transaction(() => {
    dropLedger(vaultId, noteId);
    db.prepare("INSERT OR REPLACE INTO cleanup_kept (vault_id, note_id, kept_at) VALUES (?, ?, ?)").run(vaultId, noteId, now);
  })();
}
export const keptIds = (vaultId: string): Set<string> =>
  new Set((db.prepare("SELECT note_id FROM cleanup_kept WHERE vault_id = ?").all(vaultId) as Array<{ note_id: string }>).map((r) => r.note_id));

const messageSha = (messageId: string): string => createHash("sha256").update(messageId).digest("hex");
export function rememberDeletedMail(vaultId: string, messageId: string, now = Date.now()): void {
  db.prepare("INSERT OR IGNORE INTO cleanup_deleted_mail (vault_id, message_sha, deleted_at) VALUES (?, ?, ?)").run(vaultId, messageSha(messageId), now);
}
export const wasDeletedMail = (vaultId: string, messageId: string): boolean =>
  !!db.prepare("SELECT 1 FROM cleanup_deleted_mail WHERE vault_id = ? AND message_sha = ?").get(vaultId, messageSha(messageId));

/** Test seam. */
export function resetCleanupStoreForTests(): void {
  db.exec("DELETE FROM cleanup_rules; DELETE FROM cleanup_own_rules; DELETE FROM cleanup_reviews; DELETE FROM cleanup_runs; DELETE FROM cleanup_ledger; DELETE FROM cleanup_kept; DELETE FROM cleanup_deleted_mail;");
}

/**
 * "Not the same person": pairs of person notes the OWNER has said are two
 * different humans, so the duplicate detector stops offering them
 * (SQLite; created here like `identity_candidates`, not in db.ts).
 *
 * The decision is about the pair only — it changes no note. It is applied
 * wherever detected pairs are read (`duplicatePairs` in people-review-service.ts,
 * the merge route's own detection run), so the owner's People review screen,
 * the MCP duplicate tool and the link-status counts all stop showing the pair,
 * and an agent cannot recommend merging it again (people-agent-store.ts).
 * Undo = `unmarkNotDuplicate` (the pair shows up again at the next detection).
 *
 * Rows are pinned to the vault they were made in (`vault_identity`).
 */
import { db } from "./db";
import { vaultIdentity } from "./identity-store";

db.exec(`
  CREATE TABLE IF NOT EXISTS people_not_duplicates (
    vault_identity TEXT NOT NULL,
    pair_key TEXT NOT NULL,
    a_id TEXT NOT NULL,
    b_id TEXT NOT NULL,
    decided_by TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (vault_identity, pair_key)
  );
`);

/** Order-free key of a pair of note ids (the same form as a recommendation's). */
export const notDuplicateKey = (a: string, b: string): string => [a, b].sort().join("\u0000");

export interface NotDuplicate {
  personIds: [string, string];
  decidedBy: string;
  createdAt: string;
}

/** Record that `a` and `b` are different people. Idempotent: `false` when already recorded. */
export function markNotDuplicate(vaultId: string, a: string, b: string, by: string, now = Date.now()): boolean {
  const [x, y] = [a, b].sort() as [string, string];
  return (
    db.prepare("INSERT OR IGNORE INTO people_not_duplicates (vault_identity, pair_key, a_id, b_id, decided_by, created_at) VALUES (?, ?, ?, ?, ?, ?)").run(vaultIdentity(vaultId), notDuplicateKey(a, b), x, y, by, now)
      .changes > 0
  );
}

/** Take the decision back. `false` when there was nothing to take back. */
export function unmarkNotDuplicate(vaultId: string, a: string, b: string): boolean {
  return db.prepare("DELETE FROM people_not_duplicates WHERE vault_identity = ? AND pair_key = ?").run(vaultIdentity(vaultId), notDuplicateKey(a, b)).changes > 0;
}

export function isNotDuplicate(vaultId: string, a: string, b: string): boolean {
  return !!db.prepare("SELECT 1 FROM people_not_duplicates WHERE vault_identity = ? AND pair_key = ?").get(vaultIdentity(vaultId), notDuplicateKey(a, b));
}

/** Every recorded pair key of a vault (one indexed read; the set is small). */
export function notDuplicateKeys(vaultId: string): Set<string> {
  const rows = db.prepare("SELECT pair_key FROM people_not_duplicates WHERE vault_identity = ?").all(vaultIdentity(vaultId)) as Array<{ pair_key: string }>;
  return new Set(rows.map((r) => r.pair_key));
}

/** Newest first, bounded. */
export function listNotDuplicates(vaultId: string, limit = 200): NotDuplicate[] {
  const rows = db
    .prepare("SELECT a_id, b_id, decided_by, created_at FROM people_not_duplicates WHERE vault_identity = ? ORDER BY created_at DESC, pair_key LIMIT ?")
    .all(vaultIdentity(vaultId), Math.max(1, Math.min(500, Math.floor(limit)))) as Array<{ a_id: string; b_id: string; decided_by: string; created_at: number }>;
  return rows.map((r) => ({ personIds: [r.a_id, r.b_id], decidedBy: r.decided_by, createdAt: new Date(r.created_at).toISOString() }));
}

/** Drop the pairs the owner has ruled out. */
export function withoutNotDuplicates<T extends { a: { id: string }; b: { id: string } }>(vaultId: string, pairs: T[]): T[] {
  const ruled = notDuplicateKeys(vaultId);
  return ruled.size ? pairs.filter((p) => !ruled.has(notDuplicateKey(p.a.id, p.b.id))) : pairs;
}

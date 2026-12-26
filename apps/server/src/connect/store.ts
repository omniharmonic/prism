/**
 * Connections of the limited connector: what an AI app holds after the owner approved it.
 *
 * A connection has one short-lived access token at a time in use and one refresh token, replaced each time
 * it is used. Only SHA-256 hashes are stored. A refresh token that comes back after it was replaced means two
 * parties hold it, so the whole connection ends (RFC 9700 §4.14), except within REPLAY_GRACE_MS: an app whose
 * answer got lost on the way simply asks again. Both answers work until one of them is itself renewed; from then
 * on the other, and the token they came from, count as copies.
 *
 * These tokens open `/mcp/limited` and nothing else: no other module knows their prefixes.
 */
import { randomBytes } from "node:crypto";
import { db } from "../db";
import { sha256hex } from "../auth/device";

export const ACCESS_PREFIX = "pla_";
export const REFRESH_PREFIX = "plr_";
export const ACCESS_TTL_MS = 60 * 60_000;
/** Unused this long, a connection ends. */
export const REFRESH_IDLE_MS = 90 * 86_400_000;
/** However much it is used, the owner approves again after this. */
export const CONNECTION_MAX_MS = 365 * 86_400_000;
export const CODE_TTL_MS = 60_000;
export const REQUEST_TTL_MS = 10 * 60_000;
export const REPLAY_GRACE_MS = 60_000;
const TOUCH_MS = 60_000;

db.exec(`
  CREATE TABLE IF NOT EXISTS limited_requests (
    id TEXT PRIMARY KEY, client_id TEXT NOT NULL, client_name TEXT NOT NULL, redirect_uri TEXT NOT NULL,
    code_challenge TEXT NOT NULL, state TEXT, expires_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS limited_codes (
    code_hash TEXT PRIMARY KEY, client_id TEXT NOT NULL, client_name TEXT NOT NULL, redirect_uri TEXT NOT NULL,
    code_challenge TEXT NOT NULL, email TEXT NOT NULL, expires_at INTEGER NOT NULL, used_at INTEGER,
    connection_id TEXT                         -- set when redeemed: a replay ends what it made
  );
  CREATE TABLE IF NOT EXISTS limited_connections (
    id TEXT PRIMARY KEY, client_id TEXT NOT NULL, client_name TEXT NOT NULL, redirect_uri TEXT NOT NULL, email TEXT NOT NULL,
    created_at INTEGER NOT NULL, last_used_at INTEGER, max_expires_at INTEGER NOT NULL, revoked_at INTEGER
  );
  CREATE TABLE IF NOT EXISTS limited_tokens (
    hash TEXT PRIMARY KEY, kind TEXT NOT NULL, connection_id TEXT NOT NULL,
    expires_at INTEGER NOT NULL, replaced_at INTEGER,
    parent TEXT                                -- the refresh token (hash) this one was issued for
  );
  CREATE INDEX IF NOT EXISTS limited_tokens_connection ON limited_tokens(connection_id);
`);

export interface ParkedRequest {
  id: string;
  client_id: string;
  client_name: string;
  redirect_uri: string;
  code_challenge: string;
  state: string | null;
  expires_at: number;
}
export interface Connection {
  id: string;
  client_id: string;
  client_name: string;
  redirect_uri: string;
  email: string;
  created_at: number;
  last_used_at: number | null;
  max_expires_at: number;
  revoked_at: number | null;
}
interface CodeRow extends Omit<ParkedRequest, "id" | "state"> {
  code_hash: string;
  email: string;
  used_at: number | null;
  connection_id: string | null;
}
interface TokenRow {
  hash: string;
  kind: "access" | "refresh";
  connection_id: string;
  expires_at: number;
  replaced_at: number | null;
  parent: string | null;
}
export interface Issued {
  accessToken: string;
  refreshToken: string;
  expiresIn: number;
}

const random = (bytes = 32) => randomBytes(bytes).toString("base64url");

/** Requests, codes and tokens past their time. A used code stays a day, so that a late replay is still seen. */
function sweep(now: number) {
  db.prepare("DELETE FROM limited_requests WHERE expires_at <= ?").run(now);
  db.prepare("DELETE FROM limited_codes WHERE expires_at <= ?").run(now - 86_400_000);
  db.prepare("DELETE FROM limited_tokens WHERE expires_at <= ?").run(now);
}

export function parkRequest(r: Omit<ParkedRequest, "id" | "expires_at">, now = Date.now()): ParkedRequest {
  sweep(now);
  const row: ParkedRequest = { ...r, id: random(24), expires_at: now + REQUEST_TTL_MS };
  db.prepare(
    `INSERT INTO limited_requests (id, client_id, client_name, redirect_uri, code_challenge, state, expires_at)
     VALUES (@id, @client_id, @client_name, @redirect_uri, @code_challenge, @state, @expires_at)`,
  ).run(row);
  return row;
}

export const getRequest = (id: string, now = Date.now()): ParkedRequest | null =>
  (db.prepare("SELECT * FROM limited_requests WHERE id = ? AND expires_at > ?").get(id, now) as ParkedRequest | undefined) ?? null;

/** Take the parked request: true for exactly one caller. */
export const takeRequest = (id: string): boolean => db.prepare("DELETE FROM limited_requests WHERE id = ?").run(id).changes > 0;

export function mintCode(r: ParkedRequest, email: string, now = Date.now()): string {
  const code = random();
  db.prepare(
    `INSERT INTO limited_codes (code_hash, client_id, client_name, redirect_uri, code_challenge, email, expires_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  ).run(sha256hex(code), r.client_id, r.client_name, r.redirect_uri, r.code_challenge, email, now + CODE_TTL_MS);
  return code;
}

function issue(connection: Connection, now: number, parent: string | null = null): Issued {
  const accessToken = ACCESS_PREFIX + random();
  const refreshToken = REFRESH_PREFIX + random();
  const accessEnds = Math.min(now + ACCESS_TTL_MS, connection.max_expires_at);
  const put = db.prepare("INSERT INTO limited_tokens (hash, kind, connection_id, expires_at, parent) VALUES (?, ?, ?, ?, ?)");
  put.run(sha256hex(accessToken), "access", connection.id, accessEnds, parent);
  put.run(sha256hex(refreshToken), "refresh", connection.id, Math.min(now + REFRESH_IDLE_MS, connection.max_expires_at), parent);
  return { accessToken, refreshToken, expiresIn: Math.floor((accessEnds - now) / 1000) };
}

export const getConnection = (id: string): Connection | null =>
  (db.prepare("SELECT * FROM limited_connections WHERE id = ?").get(id) as Connection | undefined) ?? null;

const live = (c: Connection | null, now: number): c is Connection => !!c && c.revoked_at === null && c.max_expires_at > now;

/** End a connection. Its tokens stop on the next request. */
export function endConnection(id: string, now = Date.now()): boolean {
  return db.transaction(() => {
    db.prepare("DELETE FROM limited_tokens WHERE connection_id = ?").run(id);
    return db.prepare("UPDATE limited_connections SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL").run(now, id).changes > 0;
  })();
}

/**
 * Exchange a code. `matches` says whether the caller proved it is the app the code was made for; a wrong
 * attempt burns the code. A code used twice ends the connection it made (RFC 6749 §4.1.2).
 */
export function redeemCode(code: string, matches: (row: Pick<CodeRow, "client_id" | "redirect_uri" | "code_challenge">) => boolean, now = Date.now()): Issued | null {
  return db.transaction(() => {
    const row = db.prepare("SELECT * FROM limited_codes WHERE code_hash = ?").get(sha256hex(code)) as CodeRow | undefined;
    if (!row) return null;
    if (row.used_at !== null) {
      if (row.connection_id) endConnection(row.connection_id, now);
      return null;
    }
    const good = row.expires_at > now && matches(row);
    const connection: Connection = {
      id: `lim_${random(12)}`, client_id: row.client_id, client_name: row.client_name, redirect_uri: row.redirect_uri, email: row.email,
      created_at: now, last_used_at: null, max_expires_at: now + CONNECTION_MAX_MS, revoked_at: null,
    };
    db.prepare("UPDATE limited_codes SET used_at = ?, connection_id = ? WHERE code_hash = ?").run(now, good ? connection.id : null, row.code_hash);
    if (!good) return null;
    db.prepare(
      `INSERT INTO limited_connections (id, client_id, client_name, redirect_uri, email, created_at, last_used_at, max_expires_at, revoked_at)
       VALUES (@id, @client_id, @client_name, @redirect_uri, @email, @created_at, @last_used_at, @max_expires_at, @revoked_at)`,
    ).run(connection);
    return issue(connection, now);
  })();
}

const token = (t: string, kind: TokenRow["kind"], now: number) =>
  db.prepare("SELECT * FROM limited_tokens WHERE hash = ? AND kind = ? AND expires_at > ?").get(sha256hex(t), kind, now) as TokenRow | undefined;

export function refresh(refreshToken: string, clientId: string, now = Date.now()): Issued | null {
  return db.transaction(() => {
    sweep(now);
    const row = token(refreshToken, "refresh", now);
    if (!row) return null;
    const connection = getConnection(row.connection_id);
    if (!live(connection, now) || connection.client_id !== clientId) return null;
    // Someone else already renewed another answer to the same question, or an answer to this one.
    const renewedElsewhere = db
      .prepare("SELECT 1 FROM limited_tokens WHERE kind = 'refresh' AND replaced_at IS NOT NULL AND hash <> @hash AND (parent = @hash OR parent = @parent)")
      .get({ hash: row.hash, parent: row.parent });
    if (renewedElsewhere || (row.replaced_at !== null && now - row.replaced_at > REPLAY_GRACE_MS)) {
      endConnection(connection.id, now);
      return null;
    }
    if (row.replaced_at === null) db.prepare("UPDATE limited_tokens SET replaced_at = ? WHERE hash = ?").run(now, row.hash);
    return issue(connection, now, row.hash);
  })();
}

/** The live connection an access token belongs to, or null. */
export function verifyAccess(accessToken: string, now = Date.now()): Connection | null {
  const row = token(accessToken, "access", now);
  const connection = row ? getConnection(row.connection_id) : null;
  if (!live(connection, now)) return null;
  if (connection.last_used_at === null || now - connection.last_used_at >= TOUCH_MS) {
    db.prepare("UPDATE limited_connections SET last_used_at = ? WHERE id = ?").run(now, connection.id);
  }
  return connection;
}

/** End the connection a token belongs to (RFC 7009: holding the token is the authority). */
export function endByToken(t: string, now = Date.now()): void {
  const row = token(t, t.startsWith(REFRESH_PREFIX) ? "refresh" : "access", now);
  if (row) endConnection(row.connection_id, now);
}

/** Live connections, newest first. One whose tokens all ran out is over too. */
export const listConnections = (now = Date.now()): Connection[] =>
  db.prepare(
    `SELECT * FROM limited_connections c WHERE revoked_at IS NULL AND max_expires_at > @now
       AND EXISTS (SELECT 1 FROM limited_tokens t WHERE t.connection_id = c.id AND t.expires_at > @now) ORDER BY created_at DESC`,
  ).all({ now }) as Connection[];

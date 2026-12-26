/**
 * The limited vault key behind `/mcp/limited` (docs/limited-connector.md).
 *
 * The VAULT enforces what this key may see, and verifies it on every request. The checks here read the payload
 * without verifying it and only catch a mistake in the set-up: a key file others can read, or a key that opens
 * the whole vault put where a limited one belongs. A limited key names its `grant`, the record in the vault
 * that says what it may see; the vault makes no access key with a grant and no list of types. Anything unclear
 * means "no key": the connector answers 503. It NEVER falls back to the server's own whole-vault token.
 *
 * Read on every request, so a renewed key works without a restart and a removed one stops at once.
 */
import { closeSync, constants, fstatSync, openSync, readFileSync } from "node:fs";
import { config } from "../config";

export type LimitedKey = { ok: true; token: string; canWrite: boolean } | { ok: false; why: string };

const MAX_KEY_BYTES = 16 * 1024;
const no = (why: string): LimitedKey => ({ ok: false, why });

/** Is this a key the connector may use? Exported for tests. */
export function checkLimitedKey(token: string, now = Date.now()): LimitedKey {
  let claims: { scope?: unknown; exp?: unknown; permissions?: Record<string, unknown> };
  try {
    claims = JSON.parse(Buffer.from(token.split(".")[1]!, "base64url").toString("utf8"));
  } catch {
    return no("the key is not a Parachute key");
  }
  const perms = claims?.permissions ?? {};
  const scopes = typeof claims?.scope === "string" ? claims.scope.split(/\s+/) : [];
  if (token === config.parachuteToken) return no("the key is this server's own key, which opens the whole vault");
  if ("scoped_tags" in perms) return no("the key is limited by tags, which is not a firm limit; make one limited to types");
  const grant = perms.grant; // a name, e.g. "work"
  if (typeof grant !== "string" || !grant) return no("the key is not limited, so it opens the whole vault");
  if (scopes.some((s) => s.endsWith(":admin"))) return no("the key has admin rights");
  if (typeof claims.exp === "number" && claims.exp * 1000 <= now) return no("the key has expired");
  return { ok: true, token, canWrite: scopes.some((s) => s.endsWith(":write")) };
}

export function readLimitedKey(path = config.limitedConnectorKeyFile): LimitedKey {
  if (!path) return no("not set up");
  let fd: number | undefined;
  try {
    // The file that is checked is the file that is read, and never one behind a link.
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
    const st = fstatSync(fd);
    if (!st.isFile() || st.size > MAX_KEY_BYTES) return no("the key file is not an ordinary file");
    if (st.mode & 0o077) return no("the key file can be read by other users of this computer (chmod 600)");
    return checkLimitedKey(readFileSync(fd, "utf8").trim());
  } catch {
    return no("the key file cannot be read");
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

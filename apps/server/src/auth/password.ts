/**
 * Password hashing with scrypt (node:crypto — no deps). Each password gets a
 * random 16-byte salt; we store `scrypt$N$salt$hash` (all hex/base64) and verify
 * in constant time. scrypt is memory-hard, a sound choice for at-rest password
 * storage on a single home server.
 */
import { scrypt, scryptSync, randomBytes, timingSafeEqual } from "node:crypto";

const KEYLEN = 64;
const COST = 16384; // 2^14 — solid for interactive login on a home server

export function hashPassword(password: string): string {
  const salt = randomBytes(16);
  const hash = scryptSync(password, salt, KEYLEN, { N: COST });
  return `scrypt$${COST}$${salt.toString("base64")}$${hash.toString("base64")}`;
}

export function verifyPassword(password: string, stored: string | null | undefined): boolean {
  if (!stored) return false;
  const parts = stored.split("$");
  if (parts.length !== 4 || parts[0] !== "scrypt") return false;
  const cost = Number(parts[1]);
  const salt = Buffer.from(parts[2]!, "base64");
  const expected = Buffer.from(parts[3]!, "base64");
  let actual: Buffer;
  try {
    actual = scryptSync(password, salt, expected.length, { N: cost });
  } catch {
    return false;
  }
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

/** A hash no password matches: checked when there is no account, so both answers take as long. */
const NOBODY = hashPassword(randomBytes(32).toString("base64"));

/**
 * `verifyPassword` for the routes anyone can call: off the main thread (each check is tens of
 * milliseconds of scrypt, during which the server would answer nobody), and as slow for an
 * account that does not exist as for one that does.
 */
export async function checkPassword(password: string, stored: string | null | undefined): Promise<boolean> {
  const parts = (stored || NOBODY).split("$");
  if (parts.length !== 4 || parts[0] !== "scrypt") return false;
  const expected = Buffer.from(parts[3]!, "base64");
  const actual = await new Promise<Buffer | null>((resolve) => {
    try {
      scrypt(password, Buffer.from(parts[2]!, "base64"), expected.length, { N: Number(parts[1]) }, (e, key) => resolve(e ? null : key));
    } catch {
      resolve(null);
    }
  });
  return !!stored && !!actual && actual.length === expected.length && timingSafeEqual(actual, expected);
}

/** Basic password policy. Returns an error message, or null if acceptable. */
export function passwordProblem(pw: string): string | null {
  if (typeof pw !== "string" || pw.length < 10) return "Password must be at least 10 characters.";
  if (pw.length > 200) return "Password is too long.";
  return null;
}

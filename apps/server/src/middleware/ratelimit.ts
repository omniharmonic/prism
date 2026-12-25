/**
 * Tiny in-memory fixed-window rate limiter. No deps; per (key, route) buckets.
 * The client is the LAST public hop of X-Forwarded-For: that is the entry our own proxy
 * (Cloudflare tunnel, Tailscale) wrote, where CF-Connecting-IP and the earlier entries can
 * be sent by the client itself when the server is not behind Cloudflare. Then
 * CF-Connecting-IP, then a constant (so a misconfigured proxy fails closed to a shared
 * bucket rather than unlimited). Suitable for a single-process
 * home server; swap for a shared store if it ever scales out.
 */
import { isIP } from "node:net";
import type { Context, MiddlewareHandler } from "hono";
import { INPROCESS_CLIENT_KEY } from "../auth/actor";

interface Bucket {
  count: number;
  resetAt: number;
}
const buckets = new Map<string, Bucket>();

function clientKey(c: Context): string {
  // An MCP tool's in-process dispatch (mcp/dispatch.ts) is keyed by its
  // credential via the private env channel — never the shared "unknown" bucket.
  const env = c.env as Record<symbol, unknown> | undefined;
  const internal = env && typeof env === "object" ? env[INPROCESS_CLIENT_KEY] : undefined;
  if (typeof internal === "string" && internal) return internal;
  return clientAddress((name) => c.req.header(name));
}

/** The address to count a request against. `direct` = the socket's peer, when there is no proxy. */
export function clientAddress(header: (name: string) => string | undefined, direct?: string): string {
  const hops = (header("x-forwarded-for") ?? "").split(",").map((h) => h.trim()).filter(Boolean);
  const outside = hops.findLast((h) => !isPrivateHop(h)) ?? (hops.length ? undefined : header("cf-connecting-ip")?.trim());
  return networkOf(outside || header("cf-connecting-ip")?.trim() || hops.at(-1) || direct || "unknown");
}

/** This machine or its own network: a proxy in between, not the client (tailnet addresses are clients). */
function isPrivateHop(ip: string): boolean {
  const v4 = ip.replace(/^::ffff:/i, "");
  return v4 === "::1" || /^(127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(v4);
}

/** An IPv6 client is its /64 (one household or server gets at least that much); IPv4 is itself. */
function networkOf(ip: string): string {
  if (isIP(ip) !== 6) return ip;
  if (/^::ffff:\d+\./i.test(ip)) return ip.slice(7);
  const [head = "", tail] = ip.split("%")[0]!.toLowerCase().split("::");
  const left = head ? head.split(":") : [];
  const right = tail ? tail.split(":") : [];
  const full = tail === undefined ? left : [...left, ...Array<string>(Math.max(0, 8 - left.length - right.length)).fill("0"), ...right];
  return `${full.slice(0, 4).map((h) => parseInt(h, 16).toString(16)).join(":")}::/64`;
}

/**
 * Count one hit against the fixed-window bucket `key`. Returns null when within
 * the limit, else the seconds until the window resets. Shared by the IP-keyed
 * middleware below and callers that key by something else (e.g. the MCP
 * endpoint's per-credential limit, mcp/router.ts).
 */
export function consumeRateLimit(key: string, max: number, windowMs: number): number | null {
  sweep();
  const now = Date.now();
  const b = buckets.get(key);
  if (!b || b.resetAt < now) {
    buckets.set(key, { count: 1, resetAt: now + windowMs });
    return null;
  }
  b.count++;
  return b.count > max ? Math.ceil((b.resetAt - now) / 1000) : null;
}

/** Is `key` currently over `max` WITHOUT counting a hit? (For "only failures count" limits.) */
export function rateLimited(key: string, max: number): number | null {
  const b = buckets.get(key);
  const now = Date.now();
  return b && b.resetAt >= now && b.count >= max ? Math.ceil((b.resetAt - now) / 1000) : null;
}

/** Tests: forget every bucket whose key starts with `prefix` (they are process memory). */
export function clearRateLimitsForTests(prefix: string): void {
  for (const k of [...buckets.keys()]) if (k.startsWith(prefix)) buckets.delete(k);
}

/** The client key (tunnel IP) the IP-keyed limits bucket on. */
export const rateLimitClientKey = (c: Context): string => clientKey(c);

/** Limit to `max` requests per `windowMs` per client for the routes it's mounted on. */
export function rateLimit(opts: { max: number; windowMs: number; name: string }): MiddlewareHandler {
  return async (c, next) => {
    const retry = consumeRateLimit(`${opts.name}:${clientKey(c)}`, opts.max, opts.windowMs);
    if (retry !== null) {
      c.header("Retry-After", String(retry));
      return c.json({ error: "rate_limited", retryAfter: retry }, 429);
    }
    await next();
  };
}

// Opportunistic cleanup so the map can't grow unbounded.
let lastSweep = 0;
function sweep(): void {
  const now = Date.now();
  if (now - lastSweep < 60_000) return;
  lastSweep = now;
  for (const [k, b] of buckets) if (b.resetAt < now) buckets.delete(k);
}

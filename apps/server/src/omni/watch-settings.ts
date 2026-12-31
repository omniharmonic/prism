/**
 * The owner's watch settings: does Omni speak its replies on the watch, and may a draft be approved
 * there. One record, read and changed by the Omni app, the Comms app and the watch app
 * (docs/omni-module.md § Watch), so a change in one shows in the others.
 *
 * Prism enforces the approval part itself on every decision (`watchRefusal`): "off" holds even for a
 * watch that has not read the new setting. Everything is off until the owner turns it on. Only the
 * owner changes it, and turning approvals ON needs a signed-in device, like an approval does.
 */
import type { Context } from "hono";
import { requestVia } from "../auth/actor";
import { NATIVE_CLIENT_ID } from "../auth/device";
import { db } from "../db";
import { requestClientId } from "../middleware/client-scope";
import { omniAudit } from "./store";

/** `worn`: only while the watch reports a pulse. It cannot tell whose wrist it is on. */
export const WATCH_APPROVALS = ["off", "worn", "on"] as const;
export type WatchApproval = (typeof WATCH_APPROVALS)[number];
export interface WatchSettings {
  /** Omni reads its replies aloud on the watch. */
  speak: boolean;
  /** Percent. Kept while `speak` is off. */
  volume: number;
  /** Drafts Omni made that are not Comms replies (email, invitations, posts). */
  omniApprovals: WatchApproval;
  /** Replies in a Comms conversation. */
  commsApprovals: WatchApproval;
}
export const DEFAULT_WATCH_SETTINGS: Readonly<WatchSettings> = Object.freeze({ speak: false, volume: 70, omniApprovals: "off", commsApprovals: "off" });

const KEY = "omni_watch_v1";
const getStmt = db.prepare("SELECT value FROM settings WHERE key = ?");
const putStmt = db.prepare("INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value");
const isApproval = (v: unknown): v is WatchApproval => (WATCH_APPROVALS as readonly unknown[]).includes(v);
const isVolume = (v: unknown): v is number => Number.isInteger(v) && (v as number) >= 10 && (v as number) <= 100;
const VALID: { [K in keyof WatchSettings]: (v: unknown) => boolean } = {
  speak: (v) => typeof v === "boolean", volume: isVolume, omniApprovals: isApproval, commsApprovals: isApproval,
};

/** The stored settings; anything missing or unreadable is its default, so approvals fail to "off". */
export function watchSettings(): WatchSettings {
  const out: Record<string, unknown> = { ...DEFAULT_WATCH_SETTINGS };
  try {
    const row = getStmt.get(KEY) as { value: string } | undefined;
    const stored = (row ? JSON.parse(row.value) : null) as Record<string, unknown> | null;
    for (const [k, ok] of Object.entries(VALID)) if (stored && ok(stored[k])) out[k] = stored[k];
  } catch {
    /* unreadable: the defaults */
  }
  return out as unknown as WatchSettings;
}

/** A change: some of the keys, each valid. Null = malformed. */
export function parseWatchPatch(v: unknown): Partial<WatchSettings> | null {
  if (!v || typeof v !== "object" || Array.isArray(v)) return null;
  const entries = Object.entries(v as Record<string, unknown>);
  return entries.length && entries.every(([k, x]) => Object.hasOwn(VALID, k) && VALID[k as keyof WatchSettings](x)) ? (v as Partial<WatchSettings>) : null;
}

const rank = (a: WatchApproval): number => WATCH_APPROVALS.indexOf(a);

/** PUT, shared by /api/omni/watch and /api/comms/watch (a Comms sign-in reaches only the latter).
 *  The route has already checked the owner and, for a session, the origin. */
export function putWatchSettings(c: Context, owner: string, body: unknown): Response {
  const via = requestVia(c);
  const refuse = (error: string, status: 400 | 403) => {
    omniAudit({ actor: owner, via, action: "watch.setting", status: "refused", error });
    return c.json({ error }, status);
  };
  const agent = (c.req.header("x-prism-action-origin") ?? "").toLowerCase() === "agent";
  if ((via !== "session" && via !== "device") || agent) return refuse("human_origin_required", 403);
  const patch = parseWatchPatch(body);
  if (!patch) return refuse("bad_request", 400);
  const cur = watchSettings();
  const next: WatchSettings = { ...cur, ...patch };
  const raises = rank(next.omniApprovals) > rank(cur.omniApprovals) || rank(next.commsApprovals) > rank(cur.commsApprovals);
  if (raises && via !== "device") return refuse("device_required", 403);
  putStmt.run(KEY, JSON.stringify(next));
  omniAudit({ actor: owner, via, action: `watch.setting:speak=${next.speak ? next.volume : "off"},omni=${next.omniApprovals},comms=${next.commsApprovals}`, status: "ok" });
  return c.json({ watch: next });
}

/**
 * What a request from the watch app says about itself: `X-Prism-Watch`, tokens separated by commas.
 * `approve` = this decision was made on the watch, after the whole draft was on its screen; `worn` =
 * it had a pulse at that moment; `reply` = the watch waits for this answer. Null = not from the watch.
 */
export function watchTokens(c: Context): Set<string> | null {
  const h = c.req.header("x-prism-watch");
  if (h === undefined || requestClientId(c) !== NATIVE_CLIENT_ID) return null;
  return new Set(h.split(",").map((t) => t.trim().toLowerCase()).filter(Boolean));
}

/** The kinds the watch shows in full. Commands, actions, payments, RSVPs and sign-ins are for a bigger screen. */
const WATCH_KINDS: ReadonlySet<string> = new Set(["email", "email-reply", "message", "tweet", "calendar-invite"]);

/** Why the owner's settings do not let the watch decide this draft; null = they do. */
export function watchRefusal(tokens: Set<string>, kind: string, comms: boolean): { error: string; detail: string } | null {
  const s = watchSettings();
  const rule = comms ? s.commsApprovals : s.omniApprovals;
  if (rule === "off" || !tokens.has("approve")) return { error: "watch_off", detail: "Approving on the watch is off for these drafts." };
  if (!WATCH_KINDS.has(kind)) return { error: "phone_only", detail: "Decide this one on your phone." };
  if (rule === "worn" && !tokens.has("worn")) return { error: "watch_not_worn", detail: "The watch is not being worn." };
  return null;
}

export function resetWatchSettingsForTests(): void { db.prepare("DELETE FROM settings WHERE key = ?").run(KEY); }

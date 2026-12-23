/**
 * Readable names for Matrix rooms in Omni: "Sam Rivera on Telegram" where the app used to
 * show `!roomSamRiveraTest01:localhost` (a `message` draft proposed outside Comms carries only
 * `{roomId, body}`; a Hermes session can carry a room id as its title).
 *
 * Display only. Nothing here changes what is stored, digested or sent: an approval's payload
 * keeps its room id, the view gains a `roomLabel` beside it.
 *
 * Where a name comes from, best first:
 *  1. Comms, when it is on (`COMMS_ENABLED`): its projected conversation title for the room
 *     (comms/naming.ts `resolveTitle` already picked a contact's name, the room name or the
 *     members' names).
 *  2. The vault's `message-thread` notes: `title` + `platform`, keyed by `matrixRoomId`.
 *     Archive copies (tag `message-archive`) are skipped, as comms/project.ts does.
 *  3. Nothing: the caller shows what it showed before.
 *
 * Lookups are synchronous over a map rebuilt at most every few minutes from ONE lean listing
 * (no bodies); `warmRoomLabels()` refreshes it and is awaited by the routes that render lists.
 */
import { db, resolveVaultEntry } from "../db";
import { config } from "../config";
import { vaultClient } from "../parachute";
import { setApprovalRoomLabelLookup, approvalRoomLabel, type RoomLabel } from "./approvals";

export type { RoomLabel } from "./approvals";

/** The fields of a `message-thread` note this module reads. */
export interface ThreadNoteRow {
  tags?: string[] | null;
  metadata?: Record<string, unknown> | null;
}

export interface RoomLabelSources {
  /** Lean listing of `message-thread` notes (metadata `matrixRoomId`, `platform`, `title`). */
  listThreadNotes: () => Promise<ThreadNoteRow[]>;
}

const CACHE_MS = 5 * 60_000;
const LIST_TIMEOUT_MS = 5_000;
const NOTE_KEYS = ["matrixRoomId", "platform", "title"];

const defaultSources: RoomLabelSources = {
  listThreadNotes: () =>
    vaultClient(resolveVaultEntry(undefined).id, { timeoutMs: LIST_TIMEOUT_MS }).listNotes({
      tags: ["message-thread"], includeContent: false, includeMetadata: NOTE_KEYS,
    }),
};
let sources: RoomLabelSources = defaultSources;

let labels = new Map<string, RoomLabel>();
let builtAt: number | null = null;
let building: Promise<void> | null = null;

/** A Matrix room id: `!opaque:server[:port]`. Bounded, no nested quantifiers (linear). */
const ROOM_ID_SOURCE = "![A-Za-z0-9._~=+/-]{1,255}:[A-Za-z0-9.-]{1,255}(?::\\d{1,5})?";
const BARE_ROOM_ID = new RegExp(`^${ROOM_ID_SOURCE}$`);

const PLATFORM_NAMES: Record<string, string> = {
  whatsapp: "WhatsApp", telegram: "Telegram", instagram: "Instagram", signal: "Signal", imessage: "iMessage",
  sms: "SMS", discord: "Discord", messenger: "Messenger", facebook: "Messenger", linkedin: "LinkedIn",
  x: "X", twitter: "X", slack: "Slack", matrix: "Matrix",
};

/** "whatsapp" → "WhatsApp"; an unlisted platform is capitalised; nothing → null. */
export function platformName(platform: string | null | undefined): string | null {
  const p = typeof platform === "string" ? platform.trim().toLowerCase() : "";
  if (!p) return null;
  return PLATFORM_NAMES[p] ?? p[0]!.toUpperCase() + p.slice(1);
}

function makeLabel(title: string, platform: string | null, commsThreadId?: string | null): RoomLabel {
  const name = platformName(platform);
  return {
    title, platform: platform ? platform.toLowerCase() : null, label: name ? `${title} on ${name}` : title,
    ...(commsThreadId ? { commsThreadId } : {}),
  };
}

/** A Comms thread id the Omni app may put in a `comms://thread/<id>` link (the app checks it again). */
const COMMS_THREAD_ID = /^th_[A-Za-z0-9_.:-]{1,197}$/;

/** A title worth showing: text that is not itself a room id. */
function usableTitle(v: unknown): string | null {
  if (typeof v !== "string") return null;
  const t = v.trim();
  return t && !BARE_ROOM_ID.test(t) ? t.slice(0, 200) : null;
}

function fromNotes(rows: ThreadNoteRow[], into: Map<string, RoomLabel>): void {
  for (const n of rows) {
    if ((n.tags ?? []).includes("message-archive")) continue;
    const md = n.metadata ?? {};
    const roomId = typeof md.matrixRoomId === "string" ? md.matrixRoomId : null;
    const title = usableTitle(md.title);
    if (!roomId || !BARE_ROOM_ID.test(roomId) || !title || into.has(roomId)) continue;
    into.set(roomId, makeLabel(title, typeof md.platform === "string" ? md.platform : null));
  }
}

/** Comms' projected title for each Matrix room (its `source_ref` is the room id), and for each
 *  iMessage/SMS chat (its `source_ref` is the chat GUID a draft carries as `roomId`): "Ann on SMS".
 *  With it, the Comms thread the conversation belongs to (after a forum merge's redirect), so the
 *  Omni app can offer "Open in Comms" on a draft proposed with only its room id (a Matrix-bridged
 *  WhatsApp/Telegram/Signal chat). Display only: it does not bind the draft to Comms, which would
 *  change how it is sent. */
function fromComms(into: Map<string, RoomLabel>): void {
  if (!config.commsEnabled) return;
  const rows = db
    .prepare(`SELECT c.source_ref AS source_ref, c.network AS network, c.title AS title,
        (SELECT COALESCE(r.to_id, m.thread_id) FROM comms_thread_members m
           LEFT JOIN comms_thread_redirects r ON r.from_id = m.thread_id
           WHERE m.conversation_id = c.id ORDER BY m.thread_id LIMIT 1) AS thread_id
      FROM comms_conversations c WHERE c.source_ref LIKE '!%' OR c.network IN ('imessage', 'sms')`)
    .all() as Array<{ source_ref: string; network: string; title: string; thread_id: string | null }>;
  for (const r of rows) {
    const title = usableTitle(r.title);
    if (!title || !r.source_ref) continue;
    const thread = r.thread_id && COMMS_THREAD_ID.test(r.thread_id) ? r.thread_id : null;
    if (r.source_ref.startsWith("!") ? BARE_ROOM_ID.test(r.source_ref) : r.source_ref.length <= 255) into.set(r.source_ref, makeLabel(title, r.network, thread));
  }
}

async function rebuild(now: number): Promise<void> {
  const next = new Map<string, RoomLabel>();
  try {
    fromNotes(await sources.listThreadNotes(), next);
  } catch (e) {
    // The vault could not be read: keep what we had (labels are a nicety, never an error).
    console.warn(`[omni] room labels: thread notes unreadable (${(e as Error)?.name ?? "error"})`);
    for (const [k, v] of labels) next.set(k, v);
  }
  try {
    fromComms(next); // after the notes: Comms' name wins
  } catch {
    /* a Comms table problem leaves the vault names */
  }
  labels = next;
  builtAt = now;
}

/** Refresh the map when it is older than the cache window. Never throws. */
export async function warmRoomLabels(now: number = Date.now()): Promise<void> {
  if (builtAt !== null && now - builtAt < CACHE_MS) return;
  building ??= rebuild(now).finally(() => {
    building = null;
  });
  await building;
}

/** The label of a Matrix room, from the cache; null when unknown. A stale cache refreshes in the background. */
export function roomLabel(roomId: string): RoomLabel | null {
  if (builtAt !== null && Date.now() - builtAt >= CACHE_MS) void warmRoomLabels();
  return labels.get(roomId) ?? null;
}

/** Replace every KNOWN room id in a text with its label ("Reply to !abc:x" → "Reply to Sam on WhatsApp"). */
export function labelRoomIdsIn(text: string | null): string | null {
  if (!text || !text.includes("!")) return text;
  return text.replace(new RegExp(ROOM_ID_SOURCE, "g"), (id) => labels.get(id)?.label ?? id);
}

/** The label for a `message` approval's room (re-exported for tests). */
export const roomLabelOf = approvalRoomLabel;

export function setRoomLabelSourcesForTests(s: RoomLabelSources | null): void {
  sources = s ?? defaultSources;
  resetRoomLabelsForTests();
}
export function resetRoomLabelsForTests(): void {
  labels = new Map();
  builtAt = null;
  building = null;
}

setApprovalRoomLabelLookup(roomLabel);

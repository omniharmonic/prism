// Comms link previews: a web link in a message gets a preview card (title, description, site,
// image) that Prism fetches, for networks whose bridge sends none (iMessage / SMS, most bridges).
//
// Two switches, both off by default, both enforced HERE (the app only draws what it is sent):
// COMMS_LINK_PREVIEWS_ENABLED and the owner's server-stored "Show link previews" setting.
//
// Who: only a link from someone the owner knows (their own messages, a DM with a person note, a
// sender or group member linked to a person) gets a preview. Anyone else's link is left as plain
// text, never recorded and never fetched, not even on a tap (owner's decision, 2026-12-01):
// fetching a stranger's link confirms receipt to whatever tracker it may be.
//
// Safety: the only URL ever fetched is one a message handed out by the timeline / stream carried
// (`comms_link_candidates`), through the media proxy's SSRF guard (public addresses only, DNS
// resolved by Prism and the checked IP dialled, redirects re-validated), plus `.ts.net` names
// refused by name. HTML only, 1 MB, 8 s, 3 redirects; the image is raster-sniffed (no SVG), 5 MB,
// and served through the signed Comms media token as `link://image/<sha256>`. No URL in logs.
import { createHash } from "node:crypto";
import { config } from "../config";
import { db } from "../db";
import { getNotifySettings } from "./notify-settings";
import { threadMembers } from "./store";
import type { LinkPreview, Message, Thread } from "./types";
import type { Span } from "./richtext";
import type { Context } from "hono";
import { DiskCache } from "../media/cache";
import { FetchError, guardedFetch, type Transport } from "../media/fetcher";
import { GuardError } from "../media/netguard";
import { BusyError } from "../media/limits";
import { sniffRaster } from "../media/sniff";
import { parseUnfurl } from "../media/unfurl-parse";
import { mediaCache, mediaPolicy, withMediaSlot } from "../routes/media";
import { requireCommsOwner } from "./guard";
import { linkImageRef, parseLinkImageRef } from "./media";
import { linkPreviewOut } from "./timeline";

export const MAX_LINK_CHARS = 2048;

/** Both switches on: the env flag and the owner's setting. */
export function linkPreviewsActive(): boolean {
  return config.commsLinkPreviewsEnabled && getNotifySettings().linkPreviews;
}

/** An http(s) URL we may ever fetch: parses, no userinfo, ≤ 2048 chars; normalised href or null. */
export function webLink(raw: string): string | null {
  if (typeof raw !== "string" || raw.length === 0 || raw.length > MAX_LINK_CHARS) return null;
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return null;
  }
  if ((u.protocol !== "https:" && u.protocol !== "http:") || u.username || u.password || !u.hostname) return null;
  return u.href.length > MAX_LINK_CHARS ? null : u.href;
}

function firstSpanLink(spans: readonly Span[], depth = 0): string | null {
  if (depth > 40) return null;
  for (const s of spans) {
    if (s.t === "link") {
      const href = webLink(s.href);
      if (href) return href;
    }
    if ("c" in s && Array.isArray(s.c)) {
      const inner = firstSpanLink(s.c, depth + 1);
      if (inner) return inner;
    }
  }
  return null;
}

const TRAILING = new Set([".", ",", ";", ":", "!", "?", ")", "]", "}", "'", '"', ">"]);

/** The first http(s) URL written in plain text (linear: one pass per "http" occurrence). */
function firstTextLink(text: string): string | null {
  let from = 0;
  for (;;) {
    const i = text.indexOf("http", from);
    if (i < 0) return null;
    from = i + 4;
    const rest = text.slice(i, i + 8).toLowerCase();
    if (!rest.startsWith("https://") && !rest.startsWith("http://")) continue;
    if (i > 0 && /[A-Za-z0-9]/.test(text[i - 1]!)) continue; // "xhttp://" is not a link
    let end = i;
    while (end < text.length && end - i <= MAX_LINK_CHARS && !/\s/.test(text[end]!) && text[end] !== "<") end++;
    if (end - i > MAX_LINK_CHARS) continue;
    while (end > i && TRAILING.has(text[end - 1]!)) end--;
    const href = webLink(text.slice(i, end));
    if (href) return href;
  }
}

/** The message's first web link: link spans of the rich text first, then the plain text. */
export function firstWebLink(m: Pick<Message, "body">): string | null {
  const body = m.body;
  if (!body) return null;
  return firstSpanLink(body.spans ?? []) ?? (typeof body.plain === "string" ? firstTextLink(body.plain) : null);
}

/** Is the sender someone the owner knows (their own message, or a person note is linked)? */
export function senderKnown(thread: Thread, m: Message): boolean {
  if (m.sender.isSelf) return true;
  if (thread.kind === "dm" && thread.personId) return true;
  if (m.sender.personId) return true;
  const id = m.sender.id.toLowerCase();
  return threadMembers(thread.id).some((r) => r.memberId === id && !!r.personId);
}

// ── Candidates + cache rows ─────────────────────────────────────────────────────────────

const DAY_MS = 86_400_000;
/** A preview is kept 7 days; "no preview" / "refused" 1 hour (a page may come back). */
export const OK_TTL_MS = 7 * DAY_MS;
export const MISS_TTL_MS = 60 * 60_000;
export const CANDIDATE_TTL_MS = 90 * DAY_MS;

let clock: () => number = Date.now;
/** Tests: a fixed clock; null restores Date.now. */
export function setLinkPreviewClockForTests(now: (() => number) | null): void { clock = now ?? Date.now; }
export const linkNow = (): number => clock();

export const linkUrlHash = (url: string): string => createHash("sha256").update(url).digest("hex");

export type PreviewStatus = "ok" | "none" | "refused";
export interface PreviewRow { url_hash: string; url: string; meta_json: string | null; image_ref: string | null; status: PreviewStatus; fetched_at: number }

const getPreviewStmt = db.prepare(`SELECT url_hash, url, meta_json, image_ref, status, fetched_at FROM comms_link_previews WHERE url_hash = ?`);

/** The cache row for a URL, or null when there is none or it is stale. */
export function freshPreviewRow(url: string, now = clock()): PreviewRow | null {
  const r = getPreviewStmt.get(linkUrlHash(url)) as PreviewRow | undefined;
  if (!r) return null;
  const ttl = r.status === "ok" ? OK_TTL_MS : MISS_TTL_MS;
  if (now - r.fetched_at >= ttl) return null;
  // The image lives in the shared media cache (LRU): once it is gone the row is stale, so the
  // preview is fetched again instead of handing out a token for bytes that no longer exist.
  const key = parseLinkImageRef(r.image_ref);
  if (r.image_ref && (!key || !mediaCache().has(key))) return null;
  return r;
}

/** A cache row → the server-side LinkPreview (imageMxc = the link-image ref; linkPreviewOut mints it). */
export function previewOfRow(r: PreviewRow): LinkPreview | null {
  if (r.status !== "ok" || !r.meta_json) return null;
  try {
    const m = JSON.parse(r.meta_json) as Partial<LinkPreview>;
    const out: LinkPreview = { url: typeof m.url === "string" ? m.url : r.url };
    if (typeof m.title === "string") out.title = m.title;
    if (typeof m.description === "string") out.description = m.description;
    if (typeof m.siteName === "string") out.siteName = m.siteName;
    if (r.image_ref) out.imageMxc = r.image_ref;
    return out;
  } catch {
    return null;
  }
}

const upsertCandidateStmt = db.prepare(`
  INSERT INTO comms_link_candidates (thread_id, message_id, url, auto, tapped_at, at) VALUES (?, ?, ?, ?, NULL, ?)
  ON CONFLICT(thread_id, message_id) DO UPDATE SET
    tapped_at = CASE WHEN comms_link_candidates.url = excluded.url THEN comms_link_candidates.tapped_at ELSE NULL END,
    url = excluded.url, auto = excluded.auto, at = excluded.at
  RETURNING tapped_at`);
const deleteCandidateStmt = db.prepare(`DELETE FROM comms_link_candidates WHERE thread_id = ? AND message_id = ?`);
const pruneCandidatesStmt = db.prepare(`DELETE FROM comms_link_candidates WHERE at < ?`);

export interface CandidateRow { thread_id: string; message_id: string; url: string; auto: number; tapped_at: number | null; at: number }
const getCandidateStmt = db.prepare(`SELECT thread_id, message_id, url, auto, tapped_at, at FROM comms_link_candidates WHERE thread_id = ? AND message_id = ?`);
export const getCandidate = (threadId: string, messageId: string): CandidateRow | null =>
  (getCandidateStmt.get(threadId, messageId) as CandidateRow | undefined) ?? null;
const tapStmt = db.prepare(`UPDATE comms_link_candidates SET tapped_at = ? WHERE thread_id = ? AND message_id = ? AND url = ?`);
/** The owner tapped `url` (only if the message still carries that link: an edit meanwhile is not tapped). */
export const markTapped = (threadId: string, messageId: string, url: string, now = clock()): void => { tapStmt.run(now, threadId, messageId, url); };

let lastPrune = 0;
function pruneThrottled(now: number): void {
  if (now - lastPrune < 60 * 60_000) return;
  lastPrune = now;
  pruneCandidatesStmt.run(now - CANDIDATE_TTL_MS);
}

/** Should this message be looked at (no bridge preview, not email / system / redacted)? */
function eligible(m: Message): boolean {
  return m.linkPreviews.length === 0 && !m.email && !m.system && !m.redacted;
}

/**
 * Mark the link messages of a page / frame on the way out (both switches on): a known sender's
 * link is recorded as a candidate, then a fresh cached preview is folded in or `link: {url, auto:
 * true}` handed out for the app to load. A stranger's link passes through untouched, and a
 * candidate left from before (an older build, or a person link removed since) is dropped so the
 * route can no longer fetch it. Everything else passes through untouched.
 */
export function withLinkPreviews(thread: Thread, messages: Message[]): Message[] {
  if (messages.length === 0 || !linkPreviewsActive()) return messages;
  const now = clock();
  pruneThrottled(now);
  return messages.map((m) => {
    if (!eligible(m)) return m;
    const url = firstWebLink(m);
    if (!url) return m;
    if (!senderKnown(thread, m)) {
      deleteCandidateStmt.run(thread.id, m.id);
      return m;
    }
    upsertCandidateStmt.get(thread.id, m.id, url, 1, now);
    const row = freshPreviewRow(url, now);
    if (row) {
      const preview = previewOfRow(row);
      return preview ? { ...m, linkPreviews: [preview] } : m; // a known "no preview": nothing to draw
    }
    return { ...m, link: { url, auto: true } };
  });
}

// ── The fetch ───────────────────────────────────────────────────────────────────────────

export const HTML_MAX_BYTES = 1024 * 1024;
export const IMAGE_MAX_BYTES = 5 * 1024 * 1024;
export const FETCH_TIMEOUT_MS = 8_000;
export const MAX_REDIRECTS = 3;
export const MAX_PREVIEW_ROWS = 5_000;
const IMAGE_NAMESPACE = "comms-link-image";

let transportOverride: Transport | undefined;
/** Tests: the canned transport (DNS is stubbed with setResolver); null = the real one. */
export function setLinkPreviewTransportForTests(t: Transport | null): void { transportOverride = t ?? undefined; }

/** A tailnet name (MagicDNS) is never fetched, however it resolves. */
const isTailnetName = (host: string): boolean => {
  const h = host.toLowerCase().replace(/\.+$/, "");
  return h === "ts.net" || h.endsWith(".ts.net");
};
/** The guarded transport, refusing tailnet names on every hop (redirects included) before dialling. */
function transport(): Transport | undefined {
  const base = transportOverride;
  return async (req) => {
    if (isTailnetName(req.host)) throw new GuardError("bad_host", "host must be a public DNS name");
    if (base) return base(req);
    const { nodeTransport } = await import("../media/fetcher");
    return nodeTransport(req);
  };
}

/** Counted, never logged with the URL. */
export const linkPreviewStats = { fetched: 0, none: 0, refused: 0 };

const upsertPreviewStmt = db.prepare(`
  INSERT INTO comms_link_previews (url_hash, url, meta_json, image_ref, status, fetched_at) VALUES (?, ?, ?, ?, ?, ?)
  ON CONFLICT(url_hash) DO UPDATE SET url = excluded.url, meta_json = excluded.meta_json, image_ref = excluded.image_ref,
    status = excluded.status, fetched_at = excluded.fetched_at`);
const trimPreviewsStmt = db.prepare(`DELETE FROM comms_link_previews WHERE url_hash IN
  (SELECT url_hash FROM comms_link_previews ORDER BY fetched_at DESC LIMIT -1 OFFSET ?)`);

/** Fetch + parse one page (and its image) under the owner's media slot. */
async function produce(url: string, owner: string): Promise<{ status: PreviewStatus; meta: LinkPreview | null; imageRef: string | null }> {
  let host: string;
  try {
    host = new URL(url).hostname;
  } catch {
    return { status: "refused", meta: null, imageRef: null };
  }
  if (isTailnetName(host)) return { status: "refused", meta: null, imageRef: null };
  const policy = mediaPolicy();
  const via = transport();
  try {
    return await withMediaSlot(owner, async () => {
      const deadline = Date.now() + FETCH_TIMEOUT_MS; // one budget for the page AND its image
      const page = await guardedFetch(url, {
        policy, maxBytes: HTML_MAX_BYTES, timeoutMs: FETCH_TIMEOUT_MS, maxRedirects: MAX_REDIRECTS,
        accept: "text/html,application/xhtml+xml;q=0.9", transport: via,
      });
      const type = (page.contentType.split(";")[0] ?? "").trim();
      if (type !== "text/html" && type !== "application/xhtml+xml") return { status: "none" as const, meta: null, imageRef: null };
      const meta = parseUnfurl(page.body.toString("utf8"), page.url);
      if (!meta.title && !meta.description) return { status: "none" as const, meta: null, imageRef: null };
      const out: LinkPreview = { url };
      if (meta.title) out.title = meta.title;
      if (meta.description) out.description = meta.description;
      if (meta.siteName) out.siteName = meta.siteName;
      let imageRef: string | null = null;
      const left = deadline - Date.now();
      if (meta.image && left >= 250) {
        try {
          const img = await guardedFetch(meta.image, {
            policy, maxBytes: IMAGE_MAX_BYTES, timeoutMs: left, maxRedirects: MAX_REDIRECTS, accept: "image/*", transport: via,
          });
          const raster = sniffRaster(img.body);
          if (raster) {
            const key = DiskCache.key(IMAGE_NAMESPACE, meta.image);
            await mediaCache().put(key, raster, img.body, (OK_TTL_MS + DAY_MS) / 1000);
            imageRef = linkImageRef(key);
          }
        } catch (e) {
          if (e instanceof BusyError) throw e;
          /* no image: the card goes without one */
        }
      }
      return { status: "ok" as const, meta: out, imageRef };
    });
  } catch (e) {
    if (e instanceof BusyError) throw e;
    if (e instanceof GuardError) return { status: "refused", meta: null, imageRef: null };
    if (e instanceof FetchError) return { status: "none", meta: null, imageRef: null };
    return { status: "none", meta: null, imageRef: null };
  }
}

const inflight = new Map<string, Promise<PreviewRow>>();

/** The preview row for a URL: a fresh cache row, a fetch already running, or a new fetch. */
export async function fetchLinkPreview(url: string, owner: string): Promise<PreviewRow> {
  const fresh = freshPreviewRow(url);
  if (fresh) return fresh;
  const hash = linkUrlHash(url);
  const pending = inflight.get(hash);
  if (pending) return pending;
  const run = (async () => {
    try {
      const r = await produce(url, owner);
      linkPreviewStats[r.status === "ok" ? "fetched" : r.status]++;
      const row: PreviewRow = { url_hash: hash, url, meta_json: r.meta ? JSON.stringify(r.meta) : null, image_ref: r.imageRef, status: r.status, fetched_at: clock() };
      upsertPreviewStmt.run(row.url_hash, row.url, row.meta_json, row.image_ref, row.status, row.fetched_at);
      trimPreviewsStmt.run(MAX_PREVIEW_ROWS);
      return row;
    } finally {
      inflight.delete(hash);
    }
  })();
  inflight.set(hash, run);
  return run;
}

// ── GET /api/comms/threads/:id/messages/:messageId/link-preview?tap=0|1 ─────────────────

export async function getLinkPreview(c: Context): Promise<Response> {
  const g = requireCommsOwner(c, { bucket: "comms-link-preview", perMinute: config.commsLinkPreviewPerMinute });
  if (!g.ok) return g.res;
  if (!linkPreviewsActive()) return c.json({ error: "link_preview_disabled" }, 404);
  const threadId = c.req.param("id") ?? "";
  const messageId = c.req.param("messageId") ?? "";
  if (threadId.length > 512 || messageId.length > 512) return c.json({ error: "not_found" }, 404);
  const cand = getCandidate(threadId, messageId);
  // Only a known sender's link is ever fetched; a stranger's row from an older build stays unread.
  if (!cand || !cand.auto) return c.json({ error: "not_found" }, 404);
  const tap = c.req.query("tap") === "1";
  // A tap is the owner's own action: a browser request another site started (a link or a form
  // elsewhere carrying the session cookie) may not record one. Native clients send no such header.
  const site = (c.req.header("sec-fetch-site") ?? "").toLowerCase();
  if (tap && (site === "cross-site" || site === "same-site")) return c.json({ error: "csrf_refused" }, 403);
  let row: PreviewRow;
  try {
    row = await fetchLinkPreview(cand.url, g.actor.email);
  } catch (e) {
    if (e instanceof BusyError) return c.json({ error: "busy" }, 503);
    throw e;
  }
  if (tap && cand.tapped_at === null) markTapped(threadId, messageId, cand.url);
  const preview = previewOfRow(row);
  const state = preview ? "ready" : row.status === "refused" ? "refused" : "none";
  return c.json({ preview: preview ? linkPreviewOut(preview, g.actor) : null, state });
}

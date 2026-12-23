// Omni media in Comms drafts (design §1): a Comms reply draft may carry ONE picture or video that
// Omni already put in the vault under `Omni/Media/`. The proposer names only `{attachmentId}`;
// everything else about the media (type, size, sha256, pixel size, duration) is read from the BYTES
// here, at propose time, and rides in the draft payload — so the digest the owner approves covers
// the exact file. At send time `readDraftMediaBytes` re-reads and re-hashes: a changed or vanished
// file is refused, never sent.
import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { Context } from "hono";
import { config } from "../config";
import { resolveVaultEntry } from "../db";
import { vaultStorageFetch, getAttachment, type AttachmentRow } from "../attachments";
import { attachmentOwningNote } from "../routes/attachments";
import { isTrashed } from "@prism/core/pages";
import { sniffAttachment } from "../media/sniff-file";
import { ApprovalInputError } from "../omni/approvals";
import { classifyAttachment, imageSize, MediaRefusal, networkMediaCap } from "./send-media";
import { ffmpegPath } from "./audio-transcode";
import { commsThreadRoom } from "./omni";
import { maxAttachmentBytes } from "./send";
import { loadMatrixCreds } from "../actions/matrix";
import { bbThreadSource } from "../bluebubbles/project";

export type DraftMedia = {
  attachmentId: string;
  kind: "image" | "video";
  mime: string;
  size: number;
  sha256: string;
  name: string;
  w?: number;
  h?: number;
  durationMs?: number;
};

/** The file is no longer there (or is no longer the file the owner approved). */
export class DraftMediaGone extends Error {
  constructor(message = "the attached picture or video is no longer available") {
    super(message);
    this.name = "DraftMediaGone";
  }
}

const ID_RE = /^a_[A-Za-z0-9_-]{22}$/;
const FOLDER = "Omni/Media/";
const MAX_READ_BYTES = 200 * 1024 * 1024;
const SNIFF_BYTES = 64 * 1024;

// ── the reusable Omni/Media attachment reader ────────────────────────────────

type Row = Pick<AttachmentRow, "id" | "name" | "mime" | "size" | "status" | "vault_id">;
export type OmniMediaMeta = { row: Row; note: { path: string; trashed: boolean } | null };
export type OmniMediaDeps = {
  /** The attachment row and its owning note (null = unknown / no note). */
  readAttachment: (id: string) => Promise<OmniMediaMeta | null>;
  /** The stored bytes (null = not there). Throws when the vault is unreachable or the file exceeds maxBytes. */
  readBytes: (row: Row, maxBytes: number) => Promise<Buffer | null>;
  /** The stored file as a Response, optionally one byte range (the Comms media route streams it). */
  openBytes: (row: Row, range: string | null) => Promise<Response | null>;
  /** Width/height/duration of a video from ffprobe (null = unknown). */
  probeVideo: (bytes: Buffer) => Promise<{ w: number; h: number; durationMs: number } | null>;
  /** A Matrix room's attachment cap: config, lowered by the homeserver's upload limit (as the attachment route). */
  matrixUploadCap: () => Promise<number>;
};

async function liveReadAttachment(id: string): Promise<OmniMediaMeta | null> {
  const row = getAttachment(id);
  if (!row) return null;
  if (row.vault_id !== resolveVaultEntry(undefined).id) return null;
  const note = await attachmentOwningNote(row);
  return { row, note: note ? { path: String((note as { path?: unknown }).path ?? ""), trashed: isTrashed(note) } : null };
}

async function liveReadBytes(row: Row, maxBytes: number): Promise<Buffer | null> {
  const stored = getAttachment(row.id);
  if (!stored) return null;
  const res = await vaultStorageFetch(stored.vault_id, stored.storage_path, null);
  if (res.status === 404) { void res.body?.cancel().catch(() => {}); return null; }
  if (res.status !== 200 || !res.body) { void res.body?.cancel().catch(() => {}); throw new Error(`the vault answered ${res.status}`); }
  const chunks: Buffer[] = [];
  let total = 0;
  const reader = res.body.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) { void reader.cancel().catch(() => {}); throw new Error("the file is larger than expected"); }
    chunks.push(Buffer.from(value.buffer, value.byteOffset, value.byteLength));
  }
  return Buffer.concat(chunks, total);
}

async function liveOpenBytes(row: Row, range: string | null): Promise<Response | null> {
  const stored = getAttachment(row.id);
  return stored ? vaultStorageFetch(stored.vault_id, stored.storage_path, range) : null;
}

const PROBE_TIMEOUT_MS = 10_000;
async function liveProbeVideo(bytes: Buffer): Promise<{ w: number; h: number; durationMs: number } | null> {
  const ff = ffmpegPath();
  if (!ff) return null;
  const probe = join(dirname(ff), "ffprobe");
  const dir = await mkdtemp(join(tmpdir(), "prism-probe-"));
  try {
    const file = join(dir, `${randomUUID()}.bin`);
    await writeFile(file, bytes, { mode: 0o600 });
    const out = await new Promise<string>((resolve, reject) => {
      const p = spawn(probe, ["-v", "error", "-select_streams", "v:0", "-show_entries", "stream=width,height:format=duration", "-of", "json", "-protocol_whitelist", "file", file], { stdio: ["ignore", "pipe", "ignore"] });
      let s = "";
      const timer = setTimeout(() => { p.kill("SIGKILL"); reject(new Error("ffprobe timed out")); }, PROBE_TIMEOUT_MS);
      p.stdout.on("data", (d: Buffer) => { if (s.length < 65_536) s += d.toString("utf8"); });
      p.on("error", (e) => { clearTimeout(timer); reject(e); });
      p.on("close", (code) => { clearTimeout(timer); if (code === 0) resolve(s); else reject(new Error(`ffprobe exited ${code}`)); });
    });
    const j = JSON.parse(out) as { streams?: Array<{ width?: number; height?: number }>; format?: { duration?: string } };
    const w = j.streams?.[0]?.width, h = j.streams?.[0]?.height;
    const d = Number(j.format?.duration);
    if (!w || !h || !Number.isInteger(w) || !Number.isInteger(h) || !Number.isFinite(d) || d <= 0) return null;
    return { w, h, durationMs: Math.round(d * 1000) };
  } catch {
    return null;
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

const liveMatrixUploadCap = () => maxAttachmentBytes(loadMatrixCreds(resolveVaultEntry(undefined).id));
const liveDeps: OmniMediaDeps = {
  readAttachment: liveReadAttachment, readBytes: liveReadBytes, openBytes: liveOpenBytes, probeVideo: liveProbeVideo, matrixUploadCap: liveMatrixUploadCap,
};
let deps: OmniMediaDeps = liveDeps;
/** Tests: replace any of the seams; null restores the live ones. */
export function setDraftMediaDepsForTests(over: Partial<OmniMediaDeps> | null): void {
  deps = over ? { ...liveDeps, ...over } : liveDeps;
}

/** The row when live under Omni/Media; "outside" when live elsewhere; null when gone. */
async function omniMediaRow(id: string): Promise<Row | "outside" | null> {
  if (!ID_RE.test(id)) return null;
  const m = await deps.readAttachment(id);
  if (!m || (m.row.status != null && m.row.status !== "live" && m.row.status !== "orphan_unreferenced")) return null;
  if (!m.note || m.note.trashed) return null;
  return m.note.path.startsWith(FOLDER) ? m.row : "outside";
}

/**
 * A live attachment under `Omni/Media/` (its note exists, is not trashed, default vault) with its
 * bytes. null = unknown, deleted, trashed or outside Omni/Media. Throws when the vault can't be read.
 */
export async function readOmniMediaAttachment(id: string, maxBytes = MAX_READ_BYTES): Promise<{ row: Row; bytes: Buffer } | null> {
  const row = await omniMediaRow(id);
  if (!row || row === "outside") return null;
  const bytes = await deps.readBytes(row, maxBytes);
  return bytes ? { row, bytes } : null;
}

/** The row of a live `Omni/Media/` attachment, without its bytes (null = unknown, trashed or elsewhere). */
export async function omniMediaOf(id: string): Promise<Row | null> {
  const row = await omniMediaRow(id);
  return !row || row === "outside" ? null : row;
}

/** The same check as `readOmniMediaAttachment`, then the stored file as a stream (optionally one range). */
export async function openOmniMedia(id: string, range: string | null): Promise<{ row: Row; res: Response } | null> {
  const row = await omniMediaOf(id);
  if (!row) return null;
  const res = await deps.openBytes(row, range);
  return res ? { row, res } : null;
}

// ── propose time ─────────────────────────────────────────────────────────────

export function draftMediaOf(payload: Record<string, unknown>): DraftMedia | null {
  const o = payload.media as Record<string, unknown> | null | undefined;
  if (!o || typeof o !== "object") return null;
  if (typeof o.attachmentId !== "string" || (o.kind !== "image" && o.kind !== "video") || typeof o.mime !== "string"
    || typeof o.size !== "number" || typeof o.sha256 !== "string" || typeof o.name !== "string") return null;
  return o as unknown as DraftMedia;
}

const AUDIO_REFUSAL = "Comms drafts can carry a picture or a video, not audio.";

const mb = (n: number): string => `${Math.round(n / 1048576)} MB`;

/** Replace `media: {attachmentId}` with the facts read from the file itself. Throws ApprovalInputError. */
export async function bindDraftMedia(payload: Record<string, unknown>): Promise<Record<string, unknown>> {
  if (payload.media === undefined) return payload;
  const given = payload.media as { attachmentId?: unknown } | null;
  const id = given && typeof given === "object" ? given.attachmentId : undefined;
  if (typeof id !== "string" || !ID_RE.test(id)) throw new ApprovalInputError("media: an attachment id (a_...) is required");
  if (typeof payload.commsThreadId !== "string") throw new ApprovalInputError("media: only a Comms reply draft can carry media");
  const room = commsThreadRoom(payload.commsThreadId, typeof payload.commsTopicId === "string" ? payload.commsTopicId : null);
  if (!room) throw new ApprovalInputError("commsThreadId: not a Comms conversation");

  const notThere = "media: that picture or video is not in the vault (unknown, deleted or in the trash)";
  const row = await omniMediaRow(id);
  if (row === "outside") throw new ApprovalInputError(`media: only pictures and videos in ${FOLDER} can be attached`);
  if (!row) throw new ApprovalInputError(notThere);
  if (row.mime.startsWith("audio/")) throw new ApprovalInputError(AUDIO_REFUSAL);
  const declared = row.mime.startsWith("video/") ? "video" : row.mime.startsWith("image/") ? "image" : null;
  if (!declared) throw new ApprovalInputError("media: only a picture or a video can be attached");
  // The attachment route's cap (routes/comms-send.ts receiveAttachment): iMessage/SMS go to
  // BlueBubbles, so the config cap only; a Matrix room's is lowered by the homeserver's limit.
  const base = bbThreadSource(payload.commsThreadId) ? config.commsSendMaxBytes : await deps.matrixUploadCap();
  // The cap is the larger of the two kinds until the bytes say which it is.
  const maxCap = Math.max(networkMediaCap(room.network, "image", base), networkMediaCap(room.network, "video", base));
  const declaredCap = networkMediaCap(room.network, declared, base);
  const tooBig = (cap: number) => new ApprovalInputError(`media: larger than the ${mb(cap)} this chat takes`);
  if (row.size > declaredCap) throw tooBig(declaredCap);

  let bytes: Buffer | null;
  try { bytes = await deps.readBytes(row, maxCap); } catch { throw new ApprovalInputError("media: the file could not be read from the vault right now; try again"); }
  if (!bytes) throw new ApprovalInputError(notThere);
  // The type comes from the bytes, never the stored mime.
  const sniffed = sniffAttachment(bytes.subarray(0, SNIFF_BYTES));
  if (sniffed?.startsWith("audio/")) throw new ApprovalInputError(AUDIO_REFUSAL);
  const kind: "image" | "video" = sniffed ? (sniffed.startsWith("video/") ? "video" : "image") : declared;
  const cap = networkMediaCap(room.network, kind, base);
  if (bytes.length > cap) throw tooBig(cap);
  let facts;
  try { facts = classifyAttachment(kind, bytes, row.name); } catch (e) {
    if (e instanceof MediaRefusal) throw new ApprovalInputError(`media: ${e.message}`);
    throw e;
  }
  const media: DraftMedia = {
    attachmentId: id, kind, mime: facts.mimetype, size: bytes.length,
    sha256: createHash("sha256").update(bytes).digest("hex"), name: facts.filename,
  };
  if (kind === "image") {
    if (facts.w && facts.h) { media.w = facts.w; media.h = facts.h; }
  } else {
    const p = await deps.probeVideo(bytes);
    if (p) { media.w = p.w; media.h = p.h; media.durationMs = p.durationMs; }
  }
  return { ...payload, media };
}

// ── send time ────────────────────────────────────────────────────────────────

/** The bytes the owner approved: re-read, re-hashed; DraftMediaGone when gone or changed. */
export async function readDraftMediaBytes(m: DraftMedia): Promise<Buffer> {
  let live: { bytes: Buffer } | null;
  try { live = await readOmniMediaAttachment(m.attachmentId, m.size); } catch { throw new DraftMediaGone("the attached file could not be read"); }
  if (!live) throw new DraftMediaGone();
  if (createHash("sha256").update(live.bytes).digest("hex") !== m.sha256) throw new DraftMediaGone("the attached file changed after it was approved");
  return live.bytes;
}

// ── old clients ──────────────────────────────────────────────────────────────

/** Does this Comms build say it can show a picture draft? `X-Comms-Features` lists tokens, comma-separated. */
export function clientShowsMedia(c: Context): boolean {
  return (c.req.header("x-comms-features") ?? "").split(",").some((t) => t.trim().toLowerCase() === "omni-media");
}

// ── the note's own pictures ──────────────────────────────────────────────────

const MAX_NOTE_MEDIA = 8;
// `omni/media-import.ts markdownFor` writes exactly these two line shapes.
const IMAGE_LINE_RE = /^!\[([^\]\n]{0,200})\]\(\/api\/attachments\/(a_[A-Za-z0-9_-]{22})\)[ \t]*$/;
const VIDEO_LINE_RE = /^\[▶ ([^\]\n]{0,200})\]\(\/api\/attachments\/(a_[A-Za-z0-9_-]{22})\)[ \t]*$/;

/**
 * The attachment links Omni's note carries as whole lines (at most 8 distinct), in order, with the
 * text those lines leave behind. `strip` limits which ids are lifted out of the text (a link whose
 * id is not in it stays as written); omitted, every parsed line is lifted.
 */
export function noteMedia(text: string, strip?: ReadonlySet<string>): { text: string; attachmentIds: { id: string; title: string }[] } {
  const found: { id: string; title: string }[] = [];
  const kept: string[] = [];
  for (const line of text.split("\n")) {
    const m = IMAGE_LINE_RE.exec(line) ?? VIDEO_LINE_RE.exec(line);
    if (!m) { kept.push(line); continue; }
    const id = m[2]!;
    const known = found.some((f) => f.id === id);
    if (!known && found.length >= MAX_NOTE_MEDIA) { kept.push(line); continue; }
    if (!known) found.push({ id, title: m[1]!.trim() });
    if (strip && !strip.has(id)) kept.push(line);
  }
  const out = kept.join("\n").replace(/\n{3,}/g, "\n\n").trim();
  return { text: out, attachmentIds: found };
}

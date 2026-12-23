/**
 * A photo from the Comms conversation Omni is working on → Media Studio's library (folder "comms").
 * Called only from the loopback + service-token hook `POST /api/omni/hooks/media/comms-to-studio` (routes/omni.ts).
 *
 * The caller names an Omni thread and a message id. The Omni thread must be an Omni-in-Comms thread whose Comms
 * thread is on record (`comms_omni_links`, written when the owner asks Omni), and the message must be one of THAT
 * conversation's cached messages (a forum: any of its topics'): another conversation's id is "not found" and its
 * bytes are never read. The bytes are typed from their content (PNG/JPEG/WebP only), never from the sender's
 * declared type, and the upload is named `chat-photo.<ext>`, never the sender's file name.
 */
import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { db, resolveVaultEntry } from "../db";
import { MediaImportError, requireMediaOrigins, STUDIO_UPLOAD_MAX_BYTES, uploadToStudio } from "../omni/media-import";
import { ATTACHMENT_EXT, sniffAttachment, type AttachmentType } from "../media/sniff-file";
import { forumTopics, isForumThread, resolveThreadRedirect } from "./forums";
import { ffmpegPath } from "./audio-transcode";
import { commsThreadOfOmni } from "./omni";
import { originalMediaBytes, type MediaBytesError } from "./media-route";
import { getThread as getCommsThread } from "./store";
import type { Message } from "./types";

type Source = (vaultId: string, ref: string, maxBytes: number) => Promise<{ bytes: Buffer; declared: string | null } | MediaBytesError>;
let source: Source = originalMediaBytes;
/** Tests only: stand in for the chat media source (Matrix / BlueBubbles). `null` restores the real one. */
export function setChatPhotoSourceForTests(s: Source | null): void { source = s ?? originalMediaBytes; }

const OK_TYPES: ReadonlySet<string> = new Set(["image/png", "image/jpeg", "image/webp"]);
const SNIFF_BYTES = 64 * 1024;
const fail = (status: MediaImportError["status"], code: string, message: string): never => { throw new MediaImportError(status, code, message); };

/** `preview`: a data URL Omni's host can write to a local file (vision_analyze refuses tailnet URLs). The same bytes
 *  when ≤ PREVIEW_MAX_BYTES, else a JPEG whose longest side is ≤ 1536 px; omitted when it can't be made. */
export interface ChatPhotoResult { libraryPath: string; url: string; sender: string; sentAt: string; preview?: string }

const PREVIEW_MAX_BYTES = 2 * 1024 * 1024;
const PREVIEW_TIMEOUT_MS = 20_000;
const PREVIEW_SIDE = 1536;
type Scaler = (bytes: Buffer, mime: string) => Promise<Buffer | null>;

/** The real scaler: ffmpeg (argument vector, no shell) on a private 0600 temp file, SIGKILL after 20 s. Null on any failure. */
const ffmpegScaler: Scaler = async (bytes, mime) => {
  const bin = ffmpegPath();
  if (!bin) return null;
  let dir: string | null = null;
  try {
    dir = await mkdtemp(join(tmpdir(), "prism-preview-"));
    const input = join(dir, `in.${ATTACHMENT_EXT[mime as AttachmentType]}`);
    const output = join(dir, "out.jpg");
    await writeFile(input, bytes, { mode: 0o600 });
    const fit = (a: string, b: string) => `if(gt(${a},${b}),min(${PREVIEW_SIDE},${a}),-2)`;
    const vf = `scale='${fit("iw", "ih")}':'${fit("ih", "iw")}'`;
    const args = ["-loglevel", "error", "-nostdin", "-y", "-i", input, "-vf", vf, "-frames:v", "1", "-q:v", "4", "-f", "image2", "-c:v", "mjpeg", output];
    const ok = await new Promise<boolean>((resolve) => {
      const child = spawn(bin, args, { stdio: "ignore", shell: false, env: { PATH: "/usr/bin:/bin" } });
      const timer = setTimeout(() => { child.kill("SIGKILL"); resolve(false); }, PREVIEW_TIMEOUT_MS);
      child.on("error", () => { clearTimeout(timer); resolve(false); });
      child.on("close", (code) => { clearTimeout(timer); resolve(code === 0); });
    });
    return ok ? await readFile(output) : null;
  } catch {
    return null;
  } finally {
    if (dir) await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
};
let scaler: Scaler = ffmpegScaler;
/** Tests only: stand in for the ffmpeg downscale. `null` restores the real one. */
export function setPreviewScalerForTests(fn: Scaler | null): void { scaler = fn ?? ffmpegScaler; }

async function previewOf(bytes: Buffer, mime: string): Promise<string | undefined> {
  if (bytes.length <= PREVIEW_MAX_BYTES) return `data:${mime};base64,${bytes.toString("base64")}`;
  try {
    const small = await scaler(bytes, mime);
    if (small && small.length > 0 && small.length <= PREVIEW_MAX_BYTES) return `data:image/jpeg;base64,${small.toString("base64")}`;
  } catch { /* a preview is a courtesy: the upload already succeeded */ }
  return undefined;
}

export async function sendChatPhotoToStudio(omniThreadId: string, messageId: string, index = 0): Promise<ChatPhotoResult> {
  requireMediaOrigins(); // unset is a 503 before anything is read
  const commsThread = commsThreadOfOmni(omniThreadId);
  const threadId = commsThread ? resolveThreadRedirect(commsThread) : null;
  if (!threadId || !getCommsThread(threadId)) return fail(404, "not_found", "that is not a Comms conversation Omni is working on");
  // The message lookup `conversationContext` uses: this conversation's cache ids only.
  const caches = isForumThread(threadId) ? forumTopics(threadId).map((t) => t.cacheId) : [threadId];
  const row = caches.length
    ? (db.prepare(`SELECT json FROM comms_messages WHERE thread_id IN (${caches.map(() => "?").join(",")}) AND (source_event_id = ? OR json_extract(json, '$.id') = ?)`).get(...caches, messageId, messageId) as { json: string } | undefined)
    : undefined;
  let msg: Message | null = null;
  try { msg = row ? (JSON.parse(row.json) as Message) : null; } catch { msg = null; }
  if (!msg) return fail(404, "not_found", "that message is not in this conversation");
  // A row without an attachments list (or a far index) has no picture there: 404, never a throw.
  const att = Array.isArray(msg.attachments) && Number.isInteger(index) && index >= 0 ? msg.attachments[index] : undefined;
  if (!att || typeof att.mxc !== "string" || !att.mxc) return fail(404, "not_found", "that message has no picture at that position");
  if (att.kind !== "image") return fail(415, "unsupported_type", "only pictures can be sent to Media Studio, not video or other files");

  const got = await source(resolveVaultEntry(undefined).id, att.mxc, STUDIO_UPLOAD_MAX_BYTES);
  if ("error" in got) {
    const msgs: Record<number, string> = { 404: "the picture is no longer available from the chat", 413: `the picture is larger than ${STUDIO_UPLOAD_MAX_BYTES / 1048576} MB, Media Studio's upload limit`, 415: "that attachment is not a picture", 502: "the chat's media source could not be reached", 503: "the chat's media source is not set up" };
    return fail(got.status, got.status === 404 ? "not_found" : got.status === 413 ? "too_large" : got.status === 415 ? "unsupported_type" : got.status === 503 ? "not_configured" : "source_unreachable", msgs[got.status]!);
  }
  if (got.bytes.length > STUDIO_UPLOAD_MAX_BYTES) return fail(413, "too_large", `the picture is larger than ${STUDIO_UPLOAD_MAX_BYTES / 1048576} MB, Media Studio's upload limit`);
  const mime = sniffAttachment(got.bytes.subarray(0, SNIFF_BYTES));
  if (mime === "image/heic" || mime === "image/heif") return fail(415, "unsupported_type", "Media Studio can't take HEIC pictures: send it as JPEG");
  if (!mime || !OK_TYPES.has(mime)) return fail(415, "unsupported_type", "Media Studio takes PNG, JPEG or WebP pictures only");

  const up = await uploadToStudio(got.bytes, mime, `chat-photo.${ATTACHMENT_EXT[mime as AttachmentType]}`, { folder: "comms" });
  const preview = await previewOf(got.bytes, mime);
  return { ...up, sender: msg.sender?.name ?? "", sentAt: msg.sentAt, ...(preview ? { preview } : {}) };
}

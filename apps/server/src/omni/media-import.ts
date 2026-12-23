/**
 * Omni media import: a finished Media Studio file (image / video / audio) becomes a note under
 * `Omni/Media/` in the default vault with the bytes attached, so Omni's reply can embed
 * `/api/attachments/<id>` and the file lives in the vault like any other attachment.
 *
 * Called only from the loopback + service-token hook `POST /api/omni/hooks/media`
 * (routes/omni.ts). The source is fetched ONLY from an origin in `OMNI_MEDIA_ORIGINS`:
 * the URL is parsed with the WHATWG parser and must have exactly such an origin, a path
 * under `/files/` with no dot-segment (raw or percent-encoded), no query, no fragment and
 * no credentials; redirects are never followed (any 3xx is a refusal). The bytes are
 * capped (200 MiB) and typed from their magic bytes (`sniffAttachment`), never from the
 * source's Content-Type: only PNG/JPEG/WebP/GIF/AVIF, MP4/WebM/QuickTime and MP3/FLAC/WAV are kept.
 *
 * Idempotency: `jobId` is recorded in the note's metadata (`omni_media_job_id`) AND in the
 * small table `omni_media_imports` (the vault client cannot query by metadata value). A
 * repeat call for a job whose attachment is still live returns the original result without
 * fetching again; concurrent calls for one job share a single in-flight import.
 */
import { db, resolveVaultEntry } from "../db";
import { vaultClient, VaultError } from "../parachute";
import { omniConfig } from "./config";
import { omniTimeZone } from "./timezone";
import { IMAGE_TYPES, ATTACHMENT_EXT, sniffAttachment, type AttachmentType } from "../media/sniff-file";
import { insertAttachment, newAttachmentId, recordOrphan, sanitizeName, usedBytes, vaultAttach, vaultUpload, vaultStorageFetch, getAttachment } from "../attachments";
import { attachmentQuotas, attachmentOwningNote } from "../routes/attachments";
import { isTrashed } from "@prism/core/pages";

db.exec(`
  CREATE TABLE IF NOT EXISTS omni_media_imports (
    job_id TEXT PRIMARY KEY,
    attachment_id TEXT NOT NULL,
    note_id TEXT NOT NULL,
    note_path TEXT NOT NULL,
    title TEXT NOT NULL,
    created_at TEXT NOT NULL
  );
`);

export const MEDIA_MAX_BYTES = 200 * 1024 * 1024;
const FETCH_TIMEOUT_MS = 180_000;
/** Enough for every magic-byte check without handing the sniffer the whole file. */
const SNIFF_BYTES = 64 * 1024;
const MEDIA_TYPES: ReadonlySet<string> = new Set([...IMAGE_TYPES, "video/mp4", "video/webm", "video/quicktime", "audio/mpeg", "audio/flac", "audio/wav"]);
const JOB_ID_RE = /^[A-Za-z0-9._:-]{1,128}$/;
const MAX_TITLE = 200;

export interface MediaImportInput {
  sourceUrl: string;
  title: string;
  prompt?: string;
  model?: string;
  jobId?: string;
  threadId?: string;
}
export interface MediaImportResult {
  attachmentId: string;
  url: string;
  noteId: string;
  notePath: string;
  mimeType: string;
  size: number;
  markdown: string;
}
export interface MediaImportDeps {
  /** Source fetch (tests stub it). Always called with `redirect: "manual"`. */
  fetch?: (url: string, init: RequestInit) => Promise<Response>;
  now?: () => Date;
  maxBytes?: number;
  /** Test seam: overrides the size-scaled vault upload timeout. */
  uploadTimeoutMs?: number;
}

/** `status` is the HTTP status the hook answers with. */
export class MediaImportError extends Error {
  constructor(readonly status: 400 | 404 | 413 | 415 | 502 | 503, readonly code: string, message: string) {
    super(message);
  }
}
const refuse = (status: MediaImportError["status"], message: string): never => {
  throw new MediaImportError(status, status === 503 ? "not_configured" : status === 400 ? "bad_request" : status === 404 ? "not_found" : status === 413 ? "too_large" : status === 415 ? "unsupported_type" : "source_unreachable", message);
};

const NOT_CONFIGURED = "Media saving isn't set up on this Prism server (OMNI_MEDIA_ORIGINS).";
/** No Media Studio origin configured: a server setup gap (503), not a bad request. */
export function requireMediaOrigins(): string[] {
  const origins = omniConfig.mediaOrigins();
  if (origins.length === 0) return refuse(503, NOT_CONFIGURED);
  return origins;
}

// ── validation ──────────────────────────────────────────────────────────────

/** The parsed URL, or a refusal. Nothing is fetched before this passes. */
export function validateSourceUrl(raw: string): URL {
  if (typeof raw !== "string" || !raw || raw.length > 2048) return refuse(400, "source_url: a Media Studio file URL");
  // The WHATWG parser silently DROPS tab/CR/LF anywhere in the input (`/.\t./` becomes `/../`), which would slip a
  // dot segment past the raw checks below: refuse every control character before parsing.
  if (/[\u0000-\u001f\u007f-\u009f]/.test(raw)) return refuse(400, "source_url: control characters are refused");
  let u: URL;
  try { u = new URL(raw); } catch { return refuse(400, "source_url: not a valid URL"); }
  const allowed = omniConfig.mediaOrigins();
  if (u.username || u.password) return refuse(400, "source_url: credentials in the URL are refused");
  if (!allowed.includes(u.origin)) return refuse(400, "source_url: origin is not in OMNI_MEDIA_ORIGINS");
  if (u.search || u.hash || raw.includes("?") || raw.includes("#")) return refuse(400, "source_url: no query string or fragment");
  // The WHATWG parser folds `..` and `%2e%2e` away before we see the path, so also check the raw text.
  const rawPath = raw.slice(raw.indexOf(u.host) + u.host.length);
  let decodedRaw: string;
  try { decodedRaw = decodeURIComponent(rawPath); } catch { return refuse(400, "source_url: malformed escape"); }
  if (decodedRaw.includes("\\") || decodedRaw.split("/").some((s) => s === ".." || s === ".")) return refuse(400, "source_url: path traversal");
  if (!u.pathname.startsWith("/files/") || u.pathname.length <= "/files/".length) return refuse(400, "source_url: path must be under /files/");
  let segments: string[];
  try { segments = u.pathname.split("/").map(decodeURIComponent); } catch { return refuse(400, "source_url: malformed escape"); }
  if (segments.some((s) => s === ".." || s === "." || s.includes("/") || s.includes("\\") || s.includes("\0"))) return refuse(400, "source_url: path traversal");
  return u;
}

/** A title safe for a vault path and a markdown label: one line, no `/` or brackets. */
function cleanTitle(raw: unknown): string {
  if (typeof raw !== "string") return refuse(400, "title: a short title");
  const t = raw
    .replace(/[\p{Cc}\p{Cf}]+/gu, " ") // control + format chars (C1, U+2028/9, bidi overrides)
    .replace(/[\\/]+/g, "-")
    .replace(/\[/g, "(")
    .replace(/\]/g, ")")
    .replace(/\s+/g, " ")
    .trim();
  if (!t) return refuse(400, "title: a short title");
  if (raw.length > MAX_TITLE) return refuse(400, `title: at most ${MAX_TITLE} characters`);
  return t;
}
const optText = (v: unknown, name: string, max: number): string | undefined => {
  if (v === undefined || v === null || v === "") return undefined;
  if (typeof v !== "string") return refuse(400, `${name}: text`);
  return v.length > max ? v.slice(0, max) : v;
};

// ── fetch ───────────────────────────────────────────────────────────────────

async function fetchCapped(url: URL, deps: MediaImportDeps, cap: number): Promise<Buffer> {
  const doFetch = deps.fetch ?? ((u: string, i: RequestInit) => globalThis.fetch(u, i));
  let res: Response;
  try {
    res = await doFetch(url.href, { method: "GET", redirect: "manual", signal: AbortSignal.timeout(FETCH_TIMEOUT_MS), headers: { accept: "image/*,video/*,audio/*" } });
  } catch (e) {
    return refuse(502, `Media Studio could not be reached (${(e as Error)?.name ?? "error"})`);
  }
  if (res.status >= 300 && res.status < 400) { void res.body?.cancel().catch(() => {}); return refuse(502, "Media Studio answered with a redirect (not followed)"); }
  if (res.status !== 200 || !res.body) { void res.body?.cancel().catch(() => {}); return refuse(502, `Media Studio answered ${res.status}`); }
  const declared = Number(res.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > cap) { void res.body.cancel().catch(() => {}); return refuse(413, `file is larger than ${Math.floor(cap / 1048576)} MiB`); }
  const chunks: Buffer[] = [];
  let total = 0;
  const reader = res.body.getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > cap) { void reader.cancel().catch(() => {}); return refuse(413, `file is larger than ${Math.floor(cap / 1048576)} MiB`); }
      chunks.push(Buffer.from(value.buffer, value.byteOffset, value.byteLength));
    }
  } catch (e) {
    if (e instanceof MediaImportError) throw e;
    return refuse(502, "Media Studio download failed");
  }
  if (total === 0) return refuse(415, "the file is empty");
  return Buffer.concat(chunks, total);
}

// ── idempotency ─────────────────────────────────────────────────────────────

interface ImportRow { job_id: string; attachment_id: string; note_id: string; note_path: string; title: string }
const markdownFor = (mime: string, title: string, id: string): string =>
  mime.startsWith("video/") ? `[▶ ${title}](/api/attachments/${id})` : mime.startsWith("audio/") ? `[♪ ${title}](/api/attachments/${id})` : `![${title}](/api/attachments/${id})`;

const escHtml = (v: string): string => v.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

/**
 * The note body, as stored HTML (a body starting with `<` is HTML to collab, so it must be valid HTML, never
 * Markdown behind a comment): the picture, or a playable video or audio block (`editor/blocks.ts` attachment), first,
 * then one labelled paragraph per detail. Every value is escaped: prompts are text, never markup.
 */
export function noteBodyHtml(p: { mime: string; title: string; attId: string; size: number; prompt?: string | null; model?: string | null; jobId?: string | null; source: string; createdAt: string; origin?: "studio" | "edit" }): string {
  const edit = p.origin === "edit";
  const src = `/api/attachments/${p.attId}`;
  const media = p.mime.startsWith("video/") || p.mime.startsWith("audio/")
    ? `<div data-type="attachment" data-kind="${p.mime.startsWith("audio/") ? "audio" : "video"}" data-src="${src}" data-name="${escHtml(p.title)}" data-size="${p.size}" data-mime="${escHtml(p.mime)}"><a href="${src}">${escHtml(p.title)}</a></div>`
    : `<img src="${src}" alt="${escHtml(p.title)}">`;
  const line = (label: string, v: string | null | undefined): string | null => (v ? `<p><strong>${label}:</strong> ${escHtml(v)}</p>` : null);
  return [
    edit ? "<!-- Saved by Omni: its own edit -->" : "<!-- Saved by Omni from Media Studio -->",
    media,
    line(edit ? "Notes" : "Prompt", p.prompt),
    line("Model", p.model),
    line(edit ? "Edit" : "Media Studio job", p.jobId),
    line("Source", p.source),
    line("Created", p.createdAt),
  ].filter((l): l is string => l !== null).join("\n");
}

function existingImport(jobId: string): MediaImportResult | null {
  const row = db.prepare("SELECT * FROM omni_media_imports WHERE job_id = ?").get(jobId) as ImportRow | undefined;
  if (!row) return null;
  const att = getAttachment(row.attachment_id);
  if (!att || att.status !== "live") {
    // The earlier import's file is gone (note deleted, swept): forget it so a retry imports afresh.
    db.prepare("DELETE FROM omni_media_imports WHERE job_id = ?").run(jobId);
    return null;
  }
  return { attachmentId: att.id, url: `/api/attachments/${att.id}`, noteId: row.note_id, notePath: row.note_path, mimeType: att.mime, size: att.size, markdown: markdownFor(att.mime, row.title, att.id) };
}

const inFlight = new Map<string, Promise<MediaImportResult>>();

/** Test seam: forget every remembered import. */
export function resetOmniMediaForTests(): void {
  db.exec("DELETE FROM omni_media_imports");
  inFlight.clear();
}

// ── import ──────────────────────────────────────────────────────────────────

export function importOmniMedia(input: MediaImportInput, deps: MediaImportDeps = {}): Promise<MediaImportResult> {
  const jobId = optText(input.jobId, "job_id", 128);
  if (jobId !== undefined && !JOB_ID_RE.test(jobId)) return Promise.reject(new MediaImportError(400, "bad_request", "job_id: letters, digits and . _ : - only"));
  if (jobId === undefined) return doImport(input, deps, undefined);
  const done = existingImport(jobId);
  if (done) return Promise.resolve(done);
  const running = inFlight.get(jobId);
  if (running) return running;
  const p = doImport(input, deps, jobId).finally(() => inFlight.delete(jobId));
  inFlight.set(jobId, p);
  return p;
}

async function doImport(input: MediaImportInput, deps: MediaImportDeps, jobId: string | undefined): Promise<MediaImportResult> {
  requireMediaOrigins();
  const url = validateSourceUrl(input.sourceUrl);
  const title = cleanTitle(input.title);
  const prompt = optText(input.prompt, "prompt", 8000);
  const model = optText(input.model, "model", 200);
  const threadId = optText(input.threadId, "thread_id", 200);
  const now = (deps.now ?? (() => new Date()))();
  const cap = deps.maxBytes ?? MEDIA_MAX_BYTES;

  const bytes = await fetchCapped(url, deps, cap);
  const mime = sniffAttachment(bytes.subarray(0, SNIFF_BYTES));
  if (!mime || !MEDIA_TYPES.has(mime)) return refuse(415, "the file is not a supported image (PNG, JPEG, WebP, GIF, AVIF), video (MP4, WebM, QuickTime) or audio (MP3, FLAC, WAV)");
  return storeMedia({ bytes, mime, title, prompt, model, threadId, jobId, source: url.href, origin: "studio", now }, deps);
}

interface StoreInput { bytes: Buffer; mime: string; title: string; prompt?: string; model?: string; threadId?: string; jobId?: string; source: string; origin: "studio" | "edit"; now: Date }

/** Shared tail of both imports: quota, the `Omni/Media/` note (file embedded from the first write), vault upload and
 *  attach, the Prism attachment row, the job record. Every failure after the note exists removes the note. */
async function storeMedia(p: StoreInput, deps: MediaImportDeps = {}): Promise<MediaImportResult> {
  const { bytes, mime, title, prompt, model, threadId, jobId, now } = p;
  const entry = resolveVaultEntry(undefined);
  const { noteQuotaBytes, vaultQuotaBytes } = attachmentQuotas();
  if (bytes.length > noteQuotaBytes || usedBytes(entry.id) + bytes.length > vaultQuotaBytes) return refuse(413, "the vault's attachment quota would be exceeded");

  const day = new Intl.DateTimeFormat("en-CA", { timeZone: omniTimeZone(), year: "numeric", month: "2-digit", day: "2-digit" }).format(now);
  const createdAt = now.toISOString();
  // The id is known before the note exists, so the body embeds the file from the first write.
  const attId = newAttachmentId();
  const content = noteBodyHtml({ mime, title, attId, size: bytes.length, prompt, model, jobId, source: p.source, createdAt, origin: p.origin });
  const metadata: Record<string, unknown> = { title, omni_media: true, omni_media_source: p.source, omni_media_kind: mime.startsWith("video/") ? "video" : mime.startsWith("audio/") ? "audio" : "image" };
  if (p.origin === "edit") metadata.omni_media_origin = "edit";
  if (jobId) metadata.omni_media_job_id = jobId;
  if (prompt) metadata.omni_media_prompt = prompt;
  if (model) metadata.omni_media_model = model;
  if (threadId) metadata.omni_media_thread_id = threadId;

  const vault = vaultClient(entry.id, { timeoutMs: 15_000 });
  const basePath = `Omni/Media/${day} ${title}`;
  let noteId = "";
  let notePath = "";
  try {
    for (let n = 1; ; n++) {
      notePath = n === 1 ? basePath : `${basePath} (${n})`;
      try {
        const note = await vault.createNote({ content, path: notePath, metadata, ifExists: "error" });
        noteId = note.id;
        break;
      } catch (e) {
        if (e instanceof VaultError && e.status === 409 && n < 50) continue; // same title the same day: next free path
        throw e;
      }
    }
  } catch (e) {
    console.warn(`[omni-media] note create failed: ${(e as Error).message}`);
    return refuse(502, "the vault could not create the note");
  }

  const row = { id: attId, vault_id: entry.id, note_id: noteId, storage_path: "", mime, size: bytes.length, name: sanitizeName(`${title}.${ATTACHMENT_EXT[mime as AttachmentType]}`), created_by: "omni:media", created_at: createdAt };
  const dropNote = async (): Promise<void> => {
    try { await vault.deleteNote(noteId); } catch (e) { console.warn(`[omni-media] could not remove the half-made note ${noteId}: ${(e as Error).message}`); }
  };
  try {
    // 60 s plus 1 s per 2 MiB, capped at 10 min: a 200 MiB video must not be cut off by a fixed 60 s.
    const timeoutMs = deps.uploadTimeoutMs ?? Math.min(600_000, 60_000 + Math.ceil(bytes.length / (2 * 1048576)) * 1000);
    const up = await vaultUpload(entry.id, new Blob([bytes as BlobPart]), `upload.${ATTACHMENT_EXT[mime as AttachmentType]}`, timeoutMs);
    row.storage_path = up.path;
  } catch (e) {
    // No orphan row here: the vault names the stored file (`<date>/<file>`) in its RESPONSE, so when the call fails or
    // times out the path that may have been written is unknowable and there is nothing true to record.
    console.warn(`[omni-media] vault upload failed: ${(e as Error).message}`);
    await dropNote();
    return refuse(502, "the vault could not store the file");
  }
  let vaultAttachmentId: string;
  try {
    vaultAttachmentId = (await vaultAttach(entry.id, noteId, row.storage_path, mime)).id;
  } catch (e) {
    // The bytes are in vault storage with no attachment row (no REST delete): record them for the owner sweep.
    try { recordOrphan(row); } catch { /* best-effort */ }
    console.warn(`[omni-media] vault attach failed (orphan recorded ${attId}): ${(e as Error).message}`);
    await dropNote();
    return refuse(502, "the vault could not attach the file");
  }
  insertAttachment({ ...row, vault_attachment_id: vaultAttachmentId || null });
  if (jobId) {
    db.prepare("INSERT OR REPLACE INTO omni_media_imports (job_id, attachment_id, note_id, note_path, title, created_at) VALUES (?, ?, ?, ?, ?, ?)").run(jobId, attId, noteId, notePath, title, createdAt);
  }
  return { attachmentId: attId, url: `/api/attachments/${attId}`, noteId, notePath, mimeType: mime, size: bytes.length, markdown: markdownFor(mime, title, attId) };
}

// ── Omni's own edit (bytes sent by the bridge) ──────────────────────────────

/** Videos only: pictures Omni makes go through Media Studio's upload (`omni_save_generated_image`). */
const EDIT_TYPES: ReadonlySet<string> = new Set(["video/mp4", "video/webm", "video/quicktime"]);

export interface EditUploadInput {
  bytes: Buffer;
  title: string;
  notes?: string;
  jobId?: string;
  threadId?: string;
}

/**
 * A video Omni edited itself (rendered on the agent host, so there is no Media Studio URL to fetch): the bridge sends
 * the bytes to the loopback + service-token hook `POST /api/omni/hooks/media/upload` and it becomes an `Omni/Media/`
 * note exactly like a Media Studio import, answered with the same `[▶ title](/api/attachments/<id>)` markdown.
 * Typed from magic bytes only; anything but MP4/WebM/QuickTime is refused (415). Same job-id idempotency as above.
 * Does not need OMNI_MEDIA_ORIGINS: nothing is fetched.
 */
export function importOmniEdit(input: EditUploadInput, deps: MediaImportDeps = {}): Promise<MediaImportResult> {
  const jobId = optText(input.jobId, "job_id", 128);
  if (jobId !== undefined && !JOB_ID_RE.test(jobId)) return Promise.reject(new MediaImportError(400, "bad_request", "job_id: letters, digits and . _ : - only"));
  const run = async (): Promise<MediaImportResult> => {
    const title = cleanTitle(input.title);
    const notes = optText(input.notes, "notes", 8000);
    const threadId = optText(input.threadId, "thread_id", 200);
    const bytes = input.bytes;
    const cap = deps.maxBytes ?? MEDIA_MAX_BYTES;
    if (!bytes || bytes.length === 0) return refuse(415, "the file is empty");
    if (bytes.length > cap) return refuse(413, `file is larger than ${Math.floor(cap / 1048576)} MiB`);
    const mime = sniffAttachment(bytes.subarray(0, SNIFF_BYTES));
    if (!mime || !EDIT_TYPES.has(mime)) return refuse(415, "the file is not a supported video (MP4, WebM, QuickTime)");
    const now = (deps.now ?? (() => new Date()))();
    return storeMedia({ bytes, mime, title, prompt: notes, threadId, jobId, source: "Omni edit", origin: "edit", now }, deps);
  };
  if (jobId === undefined) return run();
  const done = existingImport(jobId);
  if (done) return Promise.resolve(done);
  const running = inFlight.get(jobId);
  if (running) return running;
  const p = run().finally(() => inFlight.delete(jobId));
  inFlight.set(jobId, p);
  return p;
}

// ── vault picture → Media Studio ────────────────────────────────────────────

/** Media Studio's `/api/upload` takes PNG/JPEG/WebP only, at most 30 MB. */
export const STUDIO_UPLOAD_MAX_BYTES = 30 * 1024 * 1024;
const STUDIO_UPLOAD_TYPES: ReadonlySet<string> = new Set(["image/png", "image/jpeg", "image/webp"]);
const STUDIO_UPLOAD_TIMEOUT_MS = 120_000;
const ATTACHMENT_ID_RE = /^a_[A-Za-z0-9_-]{22}$/;

/** A Media Studio library path: `uploads/<...>`, no control chars, backslash, `..` segment, leading slash or scheme. */
function validLibraryPath(p: string): boolean {
  if (!p || p.length > 1024 || /[\u0000-\u001f\u007f-\u009f\\]/.test(p) || /^[/\\]/.test(p) || /^[A-Za-z][A-Za-z0-9+.-]*:/.test(p)) return false;
  if (p.split("/").some((seg) => seg === ".." || seg === ".")) return false;
  return /^uploads\/[^/]/.test(p);
}

export interface StudioSendDeps {
  /** The Media Studio POST (tests stub it). Always called with `redirect: "manual"`. */
  fetch?: (url: string, init: RequestInit) => Promise<Response>;
  timeoutMs?: number;
}

/**
 * Send a live vault image to Media Studio's library so Omni can edit it there. Only a `live` attachment whose
 * owning note still exists and is not trashed counts; the type comes from the bytes, not the stored mime.
 */
export async function sendAttachmentToStudio(attachmentId: string, deps: StudioSendDeps = {}): Promise<{ libraryPath: string; url: string }> {
  if (typeof attachmentId !== "string" || !ATTACHMENT_ID_RE.test(attachmentId)) return refuse(400, "attachment_id: an attachment id (a_...)");
  requireMediaOrigins(); // unset is a 503 before anything is looked up
  const gone = (): never => refuse(404, "that picture is not in the vault (unknown, deleted or in the trash)");
  const row = getAttachment(attachmentId);
  if (!row || row.status !== "live") return gone();
  // Only the vault the import route writes to: another vault's picture is "not found", nothing more.
  if (row.vault_id !== resolveVaultEntry(undefined).id) return gone();
  let note;
  try { note = await attachmentOwningNote(row); } catch { return refuse(502, "the vault could not be reached"); }
  if (!note || isTrashed(note)) return gone();
  if (!row.mime.startsWith("image/")) return refuse(415, "only pictures can be sent to Media Studio, not video or other files");
  if (!STUDIO_UPLOAD_TYPES.has(row.mime)) return refuse(415, "Media Studio takes PNG, JPEG or WebP pictures only");
  if (row.size > STUDIO_UPLOAD_MAX_BYTES) return refuse(413, `the picture is larger than ${STUDIO_UPLOAD_MAX_BYTES / 1048576} MB, Media Studio's upload limit`);

  let res: Response;
  try { res = await vaultStorageFetch(row.vault_id, row.storage_path, null); } catch { return refuse(502, "the vault could not be reached"); }
  if (res.status === 404) { void res.body?.cancel().catch(() => {}); return gone(); }
  if (res.status !== 200 || !res.body) { void res.body?.cancel().catch(() => {}); return refuse(502, `the vault answered ${res.status}`); }
  const chunks: Buffer[] = [];
  let total = 0;
  const reader = res.body.getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > STUDIO_UPLOAD_MAX_BYTES) { void reader.cancel().catch(() => {}); return refuse(413, `the picture is larger than ${STUDIO_UPLOAD_MAX_BYTES / 1048576} MB, Media Studio's upload limit`); }
      chunks.push(Buffer.from(value.buffer, value.byteOffset, value.byteLength));
    }
  } catch (e) {
    if (e instanceof MediaImportError) throw e;
    return refuse(502, "the vault download failed");
  }
  const bytes = Buffer.concat(chunks, total);
  const mime = sniffAttachment(bytes.subarray(0, SNIFF_BYTES));
  if (!mime || !STUDIO_UPLOAD_TYPES.has(mime)) return refuse(415, "Media Studio takes PNG, JPEG or WebP pictures only");

  const name = row.name.replace(/[^\w .()-]+/g, "_").slice(0, 120) || `picture.${ATTACHMENT_EXT[mime as AttachmentType]}`;
  return uploadToStudio(bytes, mime, name, {}, deps);
}

/** What Media Studio's `folder` field takes (`^[a-z0-9-]{1,32}$`); Prism only ever sends this one. */
export interface StudioUploadOptions { folder?: "comms" }

/**
 * POST already-checked picture bytes (PNG/JPEG/WebP, within the cap) to Media Studio's `/api/upload` and validate
 * its answer. The JSON body carries `folder` only when one is given, so older Media Studios see the same body as ever.
 */
export async function uploadToStudio(bytes: Buffer, mime: string, name: string, opts: StudioUploadOptions = {}, deps: StudioSendDeps = {}): Promise<{ libraryPath: string; url: string }> {
  const origin = requireMediaOrigins()[0];
  const doFetch = deps.fetch ?? ((u: string, i: RequestInit) => globalThis.fetch(u, i));
  let up: Response;
  try {
    up = await doFetch(`${origin}/api/upload`, {
      method: "POST",
      redirect: "manual",
      signal: AbortSignal.timeout(deps.timeoutMs ?? STUDIO_UPLOAD_TIMEOUT_MS),
      headers: { "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify({ data: `data:${mime};base64,${bytes.toString("base64")}`, name, ...(opts.folder ? { folder: opts.folder } : {}) }),
    });
  } catch (e) {
    return refuse(502, `Media Studio could not be reached (${(e as Error)?.name ?? "error"})`);
  }
  if (up.status >= 300 && up.status < 400) { void up.body?.cancel().catch(() => {}); return refuse(502, "Media Studio answered with a redirect (not followed)"); }
  if (up.status !== 200 && up.status !== 201) { void up.body?.cancel().catch(() => {}); return refuse(502, `Media Studio answered ${up.status}`); }
  let out: unknown;
  try { out = JSON.parse((await up.text()).slice(0, 65536)); } catch { return refuse(502, "Media Studio answered with something that is not JSON"); }
  const o = out as { path?: unknown; url?: unknown } | null;
  if (!o || typeof o.path !== "string" || !validLibraryPath(o.path) || typeof o.url !== "string" || !o.url || o.url.length > 2048) return refuse(502, "Media Studio's answer had no path and url");
  return { libraryPath: o.path, url: o.url };
}

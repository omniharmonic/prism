/**
 * Files an email draft carries (approval kinds `email` and `email-reply`; docs/omni-module.md § Email attachments).
 *
 * INVARIANT: the owner approves BYTES, not a path. Every attachment of a draft is a private copy Prism made
 * when the draft was proposed, held in a folder only Prism writes (`OMNI_DRAFT_ATTACHMENT_DIR`, default
 * `~/omni-draft-attachments`, 0700; files `<id>.<ext>`, 0400). The draft's payload stores, per attachment and in
 * order, `{id, name, mime, size, sha256}`, every one of them derived HERE from the copy's content (the proposer
 * names a file by id only; anything else it sends is dropped). The approval digest covers that list, so:
 *
 *  - what the app shows on the card (`GET /api/omni/approvals/:id/attachments/:attId`) is the copy, re-hashed
 *    as it is served;
 *  - approving re-hashes every copy before anything is claimed (`target_changed` otherwise);
 *  - the send script gets each copy's path AND its sha256/size/name/type on argv (`attachArgs`), all inside
 *    the one-time send grant's digest, and re-hashes the bytes it attaches. A copy that changed, a path that
 *    was swapped or an attachment added after approval cannot be sent.
 *
 * Where a copy comes from:
 *  - `stageDraftAttachment`: bytes the proposer handed over the loopback hook (the Hermes plugin read a file
 *    under ITS path rules: workspace or temporary directory, never a credential, a link or a folder);
 *  - `snapshotUpload`: a file the owner attached to a message in the app (omni/uploads.ts), named by its id.
 * The type is read from the content either way, by the rules an upload passes (`classifyStoredFile`).
 *
 * Lifetime: a copy lives while a draft that names it can still be sent (pending / being sent), and for
 * `RETRY_KEEP_MS` after a send that failed or ended unknown, or a draft sent back for revision, so a retry
 * sends the same bytes. It is deleted when its draft is sent or discarded (`releaseDraftAttachments`), and by
 * the hourly sweep once nothing names it (an expired draft, bytes staged for a draft that was never proposed).
 */
import { createHash, randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readdirSync, statSync, unlinkSync } from "node:fs";
import { readFile, rename, unlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { db } from "../db";
import { sanitizeName } from "../attachments";
import { UploadError, classifyStoredFile, getUpload, isUploadId, uploadPath } from "./uploads";

db.exec(`
CREATE TABLE IF NOT EXISTS omni_draft_attachments (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  mime TEXT NOT NULL,
  ext TEXT NOT NULL,
  size INTEGER NOT NULL,
  sha256 TEXT NOT NULL,
  source TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
`);

/** One draft: at most five files. */
export const DRAFT_MAX_ATTACHMENTS = 5;
/** One draft: 18 MB of files together. Proton refuses a message over 25 MB and base64 with its line breaks
 *  adds 37%, so 18 MB of files is 24.7 MB on the wire (20 MB would be 27 MB). proton_send.py has the same cap. */
export const DRAFT_MAX_BYTES = 18_000_000;
/** Bytes staged for a draft that has not been proposed yet are kept this long. */
export const STAGED_GRACE_MS = 60 * 60_000;
/** After a failed / unknown send, or a draft sent back for revision: how long its files stay for the retry. */
export const RETRY_KEEP_MS = 7 * 24 * 60 * 60_000;
/** Copies the store may hold at once (a runaway proposer is refused, not served). */
export const STORE_MAX_FILES = 500;
const NAME_MAX = 120;
const SNIFF_BYTES = 4096;
const ID_RE = /^da_[A-Za-z0-9_-]{22}$/;
const SHA_RE = /^[a-f0-9]{64}$/;
/** What the name of a file of each type may end in (proton_send.py checks the same). */
const EXTENSIONS: Record<string, readonly string[]> = {
  "application/pdf": ["pdf"],
  "image/png": ["png"],
  "image/jpeg": ["jpg", "jpeg"],
  "image/gif": ["gif"],
  "image/webp": ["webp"],
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document": ["docx"],
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet": ["xlsx"],
  "application/vnd.openxmlformats-officedocument.presentationml.presentation": ["pptx"],
  "text/plain": ["txt"],
  "text/markdown": ["md", "markdown"],
  "text/csv": ["csv"],
  "application/json": ["json"],
};

export class DraftAttachmentError extends Error {
  constructor(
    public code: string,
    public status: 400 | 404 | 409 | 413 | 415 | 422 | 429 | 500,
    message: string,
  ) {
    super(message);
  }
}

/** What a draft's payload stores per attachment, and what its digest covers. All of it comes from the copy. */
export interface DraftAttachmentFact {
  id: string;
  name: string;
  mime: string;
  size: number;
  sha256: string;
}
interface Row extends DraftAttachmentFact {
  ext: string;
  source: string;
  createdAt: number;
}
type Raw = { id: string; name: string; mime: string; ext: string; size: number; sha256: string; source: string; created_at: number };
const rowOf = (r: Raw | undefined): Row | null => (r ? { id: r.id, name: r.name, mime: r.mime, ext: r.ext, size: r.size, sha256: r.sha256, source: r.source, createdAt: r.created_at } : null);
const factOf = (r: Row): DraftAttachmentFact => ({ id: r.id, name: r.name, mime: r.mime, size: r.size, sha256: r.sha256 });

export const isDraftAttachmentId = (v: unknown): v is string => typeof v === "string" && ID_RE.test(v);
const newId = (): string => `da_${randomBytes(16).toString("base64url")}`;
const sha256 = (b: Buffer): string => createHash("sha256").update(b).digest("hex");

/** The store, created 0700 (and put back to 0700 if something loosened it). */
export function draftAttachmentDir(): string {
  const raw = process.env.OMNI_DRAFT_ATTACHMENT_DIR?.trim();
  const dir = raw ? (raw.startsWith("~/") ? join(homedir(), raw.slice(2)) : raw) : join(homedir(), "omni-draft-attachments");
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true, mode: 0o700 });
  try {
    if ((statSync(dir).mode & 0o777) !== 0o700) chmodSync(dir, 0o700);
  } catch {
    /* a folder we cannot chmod is still usable: every file is checked by its hash */
  }
  return dir;
}
/** Where a copy is, WITHOUT touching the disk (the argv and the digest are built from this). */
function storePath(id: string, ext: string): string {
  const raw = process.env.OMNI_DRAFT_ATTACHMENT_DIR?.trim();
  const dir = raw ? (raw.startsWith("~/") ? join(homedir(), raw.slice(2)) : raw) : join(homedir(), "omni-draft-attachments");
  return join(dir, `${id}.${ext}`);
}
const getRow = (id: string): Row | null => (isDraftAttachmentId(id) ? rowOf(db.prepare("SELECT * FROM omni_draft_attachments WHERE id = ?").get(id) as Raw | undefined) : null);

/** The name the recipient sees: sanitised, no longer than 120 characters, ending in an extension of its type. */
function displayName(raw: string, mime: string, ext: string): string {
  let name = sanitizeName(raw).replace(/[\r\n\t]/g, " ").replace(/\s+/g, " ").trim().replace(/^\.+/, "");
  const dot = name.lastIndexOf(".");
  const has = dot > 0 ? name.slice(dot + 1).toLowerCase() : "";
  let stem = dot > 0 && (EXTENSIONS[mime] ?? []).includes(has) ? name.slice(0, dot) : name;
  const end = dot > 0 && (EXTENSIONS[mime] ?? []).includes(has) ? name.slice(dot + 1) : ext;
  stem = [...stem].slice(0, NAME_MAX - end.length - 1).join("").trim() || "attachment";
  name = `${stem}.${end}`;
  return name;
}

/**
 * Keep `bytes` as a new copy. The type comes from the content (a picture by its magic bytes; a document by an
 * allowed extension AND content that agrees). 413 over the cap; 415 not an attachable type; 429 a full store.
 */
async function keep(bytes: Buffer, rawName: string, source: string): Promise<Row> {
  if (!bytes.length) throw new DraftAttachmentError("bad_request", 400, "the file is empty");
  if (bytes.length > DRAFT_MAX_BYTES) throw new DraftAttachmentError("too_large", 413, `the attachments of one email can be at most ${DRAFT_MAX_BYTES / 1_000_000} MB together`);
  const held = (db.prepare("SELECT COUNT(*) AS n FROM omni_draft_attachments").get() as { n: number }).n;
  if (held >= STORE_MAX_FILES) throw new DraftAttachmentError("store_full", 429, "too many draft attachments are waiting; decide on the open drafts first");
  const id = newId();
  const part = join(draftAttachmentDir(), `${id}.part`);
  try {
    await writeFile(part, bytes, { flag: "wx", mode: 0o600 });
    let type: { mime: string; ext: string };
    try {
      type = await classifyStoredFile(part, typeof rawName === "string" ? rawName : "", bytes.subarray(0, SNIFF_BYTES), bytes.length);
    } catch (e) {
      if (e instanceof UploadError) throw new DraftAttachmentError("unsupported_type", 415, e.message);
      throw e;
    }
    if (!EXTENSIONS[type.mime]) throw new DraftAttachmentError("unsupported_type", 415, "that type of file cannot be attached to an email");
    // A PDF is attached as a PDF or not at all: never under a text name that a mail client would open as text.
    if (type.mime !== "application/pdf" && bytes.subarray(0, 5).toString("latin1") === "%PDF-") throw new DraftAttachmentError("unsupported_type", 415, "that file is a PDF; name it .pdf");
    const row: Row = { id, name: displayName(rawName, type.mime, type.ext), mime: type.mime, ext: type.ext, size: bytes.length, sha256: sha256(bytes), source, createdAt: Date.now() };
    const final = storePath(id, type.ext);
    await rename(part, final);
    try {
      chmodSync(final, 0o400);
    } catch {
      /* read-only is a courtesy; the hash is the check */
    }
    db.prepare("INSERT INTO omni_draft_attachments (id, name, mime, ext, size, sha256, source, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)").run(row.id, row.name, row.mime, row.ext, row.size, row.sha256, row.source, row.createdAt);
    return row;
  } catch (e) {
    await unlink(part).catch(() => {});
    throw e;
  }
}

/** Bytes a proposer handed over the loopback hook, kept as a copy that a draft can name by its id. */
export async function stageDraftAttachment(bytes: Buffer, name: string): Promise<DraftAttachmentFact> {
  return factOf(await keep(bytes, name, "agent"));
}

/** A copy of a file the owner attached to a message in the app (omni/uploads.ts), taken now. */
export async function snapshotUpload(uploadId: string): Promise<DraftAttachmentFact> {
  const up = isUploadId(uploadId) ? getUpload(uploadId) : null;
  const gone = (): DraftAttachmentError => new DraftAttachmentError("attachment_not_found", 422, "an attachment is no longer available; attach it again");
  if (!up || up.expiredAt) throw gone();
  if (up.size > DRAFT_MAX_BYTES) throw new DraftAttachmentError("too_large", 413, `the attachments of one email can be at most ${DRAFT_MAX_BYTES / 1_000_000} MB together`);
  let bytes: Buffer;
  try {
    bytes = await readFile(uploadPath(up));
  } catch {
    throw gone();
  }
  return factOf(await keep(bytes, up.name, `upload:${up.id}`));
}

/**
 * A draft's attachments as named by the proposer (`[{id}]`, ids of staged copies or of uploads) turned into
 * the facts the payload stores. An upload is copied now. Count, total size, order and uniqueness are checked.
 */
export async function bindDraftAttachments(refs: ReadonlyArray<{ id: string }>): Promise<DraftAttachmentFact[]> {
  if (refs.length > DRAFT_MAX_ATTACHMENTS) throw new DraftAttachmentError("too_many_attachments", 422, `at most ${DRAFT_MAX_ATTACHMENTS} attachments per email`);
  // Sizes first, from what is already known, so a draft that would be too large is refused with the
  // numbers BEFORE any upload is copied (nothing is left behind by a refusal).
  const planned = refs.reduce((n, ref) => n + (isDraftAttachmentId(ref.id) ? (getRow(ref.id)?.size ?? 0) : isUploadId(ref.id) ? (getUpload(ref.id)?.size ?? 0) : 0), 0);
  if (planned > DRAFT_MAX_BYTES) throw tooLargeTogether(planned);
  // The same id twice (an upload named twice would otherwise become two different copies).
  if (new Set(refs.map((r) => r.id)).size !== refs.length) throw new DraftAttachmentError("bad_request", 400, "the same attachment is listed twice");
  const out: DraftAttachmentFact[] = [];
  // Copies made from uploads in THIS call: a refusal further on deletes them again (no draft names them yet).
  const made: string[] = [];
  try {
    for (const ref of refs) {
      let fact: DraftAttachmentFact;
      if (isDraftAttachmentId(ref.id)) {
        const row = getRow(ref.id);
        if (!row || !existsSync(storePath(row.id, row.ext))) throw new DraftAttachmentError("attachment_not_found", 422, "an attachment is no longer available; attach the file again");
        fact = factOf(row);
      } else if (isUploadId(ref.id)) {
        fact = await snapshotUpload(ref.id);
        made.push(fact.id);
      } else {
        throw new DraftAttachmentError("bad_request", 400, "an attachment is named by its id");
      }
      out.push(fact);
    }
    if (new Set(out.map((f) => f.id)).size !== out.length) throw new DraftAttachmentError("bad_request", 400, "the same attachment is listed twice");
    const total = out.reduce((n, f) => n + f.size, 0);
    if (total > DRAFT_MAX_BYTES) throw tooLargeTogether(total);
  } catch (e) {
    releaseDraftAttachments(made);
    throw e;
  }
  return out;
}
const megabytes = (n: number): string => (n / 1_000_000).toFixed(1);
/** "these files are 21.4 MB together; an email can carry at most 18 MB" */
const tooLargeTogether = (bytes: number): DraftAttachmentError =>
  new DraftAttachmentError("attachments_too_large", 413, `these files are ${megabytes(bytes)} MB together; the attachments of one email can be at most ${DRAFT_MAX_BYTES / 1_000_000} MB together`);

/**
 * The attachments a stored payload carries, strictly: `[]` when it has none, `null` when `attachments` is
 * present but is not a list of complete facts (an unbound or tampered payload: never sendable).
 */
export function draftAttachmentsOf(payload: Record<string, unknown> | null | undefined): DraftAttachmentFact[] | null {
  const v = payload?.attachments;
  if (v === undefined || v === null) return [];
  if (!Array.isArray(v) || v.length === 0 || v.length > DRAFT_MAX_ATTACHMENTS) return null;
  const out: DraftAttachmentFact[] = [];
  for (const x of v) {
    if (!x || typeof x !== "object" || Array.isArray(x)) return null;
    const o = x as Record<string, unknown>;
    if (Object.keys(o).sort().join(",") !== "id,mime,name,sha256,size") return null;
    if (!isDraftAttachmentId(o.id) || typeof o.name !== "string" || !o.name || typeof o.mime !== "string" || !EXTENSIONS[o.mime]) return null;
    if (typeof o.size !== "number" || !Number.isSafeInteger(o.size) || o.size <= 0 || typeof o.sha256 !== "string" || !SHA_RE.test(o.sha256)) return null;
    out.push({ id: o.id, name: o.name, mime: o.mime, size: o.size, sha256: o.sha256 });
  }
  if (new Set(out.map((f) => f.id)).size !== out.length) return null;
  if (out.reduce((n, f) => n + f.size, 0) > DRAFT_MAX_BYTES) return null;
  return out;
}

/** The ids a payload names, bound or not (for bookkeeping only: never for sending). */
export function draftAttachmentIds(payload: Record<string, unknown> | null | undefined): string[] {
  const v = payload?.attachments;
  if (!Array.isArray(v)) return [];
  return v.map((x) => (x && typeof x === "object" ? (x as Record<string, unknown>).id : x)).filter(isDraftAttachmentId);
}

export class DraftAttachmentChanged extends Error {}

/**
 * The copy's bytes, PROVEN to be the ones the payload names: the store's own record must still say what the
 * payload says, and the file must hash to it. Throws `DraftAttachmentChanged` otherwise (gone, other bytes).
 */
export async function readDraftAttachment(fact: DraftAttachmentFact): Promise<Buffer> {
  const row = getRow(fact.id);
  if (!row || row.sha256 !== fact.sha256 || row.size !== fact.size || row.name !== fact.name || row.mime !== fact.mime) throw new DraftAttachmentChanged("the attachment is gone or is not the approved one");
  let bytes: Buffer;
  try {
    bytes = await readFile(storePath(row.id, row.ext));
  } catch {
    throw new DraftAttachmentChanged("the attachment's file is gone");
  }
  if (bytes.length !== fact.size || sha256(bytes) !== fact.sha256) throw new DraftAttachmentChanged("the attachment's file changed");
  return bytes;
}

/**
 * One `--attach` value per attachment for proton_send.py, in order: a JSON object with exactly
 * `{path, sha256, size, name, mime}`. The SAME strings are hashed into the send grant's digest (send-grant.ts
 * `emailSendDigest`), and the script hashes the raw strings it received: path, bytes, name and type are bound.
 * `null` when the payload's attachments are not complete facts, or the store no longer knows one of them.
 */
export function attachArgs(payload: Record<string, unknown>): string[] | null {
  const facts = draftAttachmentsOf(payload);
  if (facts === null) return null;
  const out: string[] = [];
  for (const f of facts) {
    const row = getRow(f.id);
    if (!row || row.sha256 !== f.sha256 || row.size !== f.size || row.name !== f.name || row.mime !== f.mime) return null;
    out.push(JSON.stringify({ path: storePath(row.id, row.ext), sha256: f.sha256, size: f.size, name: f.name, mime: f.mime }));
  }
  return out;
}

// ── lifetime ────────────────────────────────────────────────────────────────

/** Ids named by drafts that can still be sent (`live`), and by ones kept for a retry (`kept`). */
function referenced(now: number): { live: Set<string>; kept: Set<string> } {
  const live = new Set<string>();
  const kept = new Set<string>();
  let rows: Array<{ payload: string; status: string; decided_at: number | null; expires_at: number }> = [];
  try {
    rows = db
      .prepare("SELECT payload, status, decided_at, expires_at FROM omni_approvals WHERE kind IN ('email', 'email-reply') AND status IN ('pending', 'approved', 'failed', 'unknown', 'revised') AND payload LIKE '%\"attachments\"%'")
      .all() as typeof rows;
  } catch {
    return { live, kept }; // the approvals table is not there yet (first start): nothing is named
  }
  for (const r of rows) {
    let ids: string[] = [];
    try {
      ids = draftAttachmentIds(JSON.parse(r.payload) as Record<string, unknown>);
    } catch {
      continue;
    }
    if (r.status === "approved" || (r.status === "pending" && r.expires_at > now)) for (const id of ids) live.add(id);
    else if (r.status !== "pending" && (r.decided_at ?? 0) > now - RETRY_KEEP_MS) for (const id of ids) kept.add(id);
  }
  return { live, kept };
}

function remove(row: Pick<Row, "id" | "ext">): void {
  try {
    unlinkSync(storePath(row.id, row.ext));
  } catch {
    /* already gone */
  }
  db.prepare("DELETE FROM omni_draft_attachments WHERE id = ?").run(row.id);
}

/**
 * These copies' draft was sent or discarded (or the owner removed them from it): delete each one that no
 * draft which can still be sent names. Returns how many were deleted.
 */
export function releaseDraftAttachments(ids: readonly string[], now = Date.now()): number {
  if (!ids.length) return 0;
  const { live } = referenced(now);
  let n = 0;
  for (const id of new Set(ids)) {
    const row = getRow(id);
    if (!row || live.has(id)) continue;
    remove(row);
    n++;
  }
  return n;
}

/** Delete every copy nothing names any more (an expired draft, a retry window that ended, bytes staged for a
 *  draft that never came), and stray files. Returns how many copies were deleted. */
export function sweepDraftAttachments(now = Date.now()): number {
  const { live, kept } = referenced(now);
  let n = 0;
  const rows = (db.prepare("SELECT * FROM omni_draft_attachments").all() as Raw[]).map((r) => rowOf(r)!);
  for (const row of rows) {
    if (live.has(row.id) || kept.has(row.id) || row.createdAt > now - STAGED_GRACE_MS) continue;
    remove(row);
    n++;
  }
  try {
    const dir = draftAttachmentDir();
    const known = new Set((db.prepare("SELECT id, ext FROM omni_draft_attachments").all() as Array<{ id: string; ext: string }>).map((r) => `${r.id}.${r.ext}`));
    for (const f of readdirSync(dir)) {
      if (known.has(f)) continue;
      const p = join(dir, f);
      if (statSync(p).isFile() && statSync(p).mtimeMs < now - STAGED_GRACE_MS) unlinkSync(p);
    }
  } catch {
    /* the folder is unreadable right now: the next sweep tries again */
  }
  return n;
}

let sweeper: NodeJS.Timeout | null = null;
export function startDraftAttachmentSweeper(): void {
  if (sweeper) return;
  const run = () => {
    try {
      const n = sweepDraftAttachments();
      if (n) console.log(`[omni] draft attachments: removed ${n} file(s) no draft names`);
    } catch (e) {
      console.error(`[omni] draft attachments: sweep failed (${(e as Error).name})`);
    }
  };
  run();
  sweeper = setInterval(run, 60 * 60_000);
  sweeper.unref?.();
}

export function resetDraftAttachmentsForTests(): void {
  for (const r of db.prepare("SELECT * FROM omni_draft_attachments").all() as Raw[]) {
    try {
      unlinkSync(storePath(r.id, r.ext));
    } catch {
      /* already gone */
    }
  }
  db.exec("DELETE FROM omni_draft_attachments");
}

/** `Content-Disposition` for serving a copy to the app: always a download, the name RFC 5987-encoded. */
export function contentDisposition(name: string): string {
  const ascii = name.replace(/[^\x20-\x7e]/g, "_").replace(/["\\]/g, "_");
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(name).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`)}`;
}

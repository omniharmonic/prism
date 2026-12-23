// Files dropped on the native window (the page half of drag-drop, native/extras.ts).
// Pure: no DOM beyond File / TextDecoder, so scripts/verify-drop-files.ts runs it in Node.
// Only the files the user dropped are ever read, and only .md / .markdown / .txt ones.

export interface Dropped {
  notes: Array<{ name: string; content: string }>;
  skipped: Array<{ name: string; reason: string }>;
}

/** The drop caps (the same as the shell's former Rust reader). */
export const DROP_LIMITS = { files: 10, fileBytes: 1024 * 1024, totalBytes: 4 * 1024 * 1024, nameChars: 120 } as const;
export const REASON_ATTACHMENT = "Attachments aren't supported yet.";

const isTextNote = (name: string) => /\.(md|markdown|txt)$/i.test(name);
const displayName = (raw: string) =>
  // eslint-disable-next-line no-control-regex
  Array.from(raw.replace(/[\u0000-\u001f\u007f-\u009f]/g, " ")).slice(0, DROP_LIMITS.nameChars).join("").trim() || "file";

/** Filter + read a drop, in drop order; the caps apply in that order. */
export async function readDroppedFiles(items: Array<{ file: File; isDirectory?: boolean }>): Promise<Dropped> {
  const out: Dropped = { notes: [], skipped: [] };
  let total = 0;
  for (const [i, { file, isDirectory }] of items.entries()) {
    const name = displayName(file.name);
    const skip = (reason: string) => out.skipped.push({ name, reason });
    if (i >= DROP_LIMITS.files) { skip("Too many files at once (10 max)."); continue; }
    if (isDirectory) { skip("Folders aren't supported."); continue; }
    if (!isTextNote(file.name)) { skip(REASON_ATTACHMENT); continue; }
    if (file.size > DROP_LIMITS.fileBytes) { skip("Too large (1 MB max per file)."); continue; }
    if (total + file.size > DROP_LIMITS.totalBytes) { skip("This drop is too large (4 MB total)."); continue; }
    let bytes: ArrayBuffer;
    try {
      bytes = await file.arrayBuffer();
    } catch {
      skip("Couldn't read this file.");
      continue;
    }
    if (bytes.byteLength > DROP_LIMITS.fileBytes) { skip("Too large (1 MB max per file)."); continue; }
    let content: string;
    try {
      content = new TextDecoder("utf-8", { fatal: true }).decode(bytes); // a leading BOM is dropped
    } catch {
      skip("Not a UTF-8 text file.");
      continue;
    }
    total += bytes.byteLength;
    out.notes.push({ name, content });
  }
  return out;
}

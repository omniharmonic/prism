/**
 * Files dropped on the native window (src/native/dropFiles.ts): the page reads them now
 * that the shell's native drop handler is off (it swallowed the sidebar's drag and drop).
 *   only .md / .markdown / .txt are read; everything else is reported, never read;
 *   1 MB per file, 4 MB and 10 files per drop, in drop order; UTF-8 only, a BOM dropped;
 *   a folder is reported, never read.
 * Run: npm run verify:drop -w @prism/web
 */
import assert from "node:assert/strict";
import { DROP_LIMITS, REASON_ATTACHMENT, readDroppedFiles } from "../src/native/dropFiles.ts";

const text = (name: string, body: string | Uint8Array) => ({ file: new File([body], name) });
const reads: string[] = [];
/** A file whose bytes must never be read. */
const untouchable = (name: string, size = 10) => {
  const file = new File([new Uint8Array(size)], name);
  Object.defineProperty(file, "arrayBuffer", { value: async () => { reads.push(name); return new ArrayBuffer(size); } });
  return { file };
};

// 1. Text notes are read; the rest is reported and never read.
{
  const d = await readDroppedFiles([text("Field notes.md", "# Hello"), text("todo.TXT", "a\nb"), text("Plan.markdown", "x"), untouchable("photo.png"), untouchable("a.md.exe")]);
  assert.deepEqual(d.notes, [{ name: "Field notes.md", content: "# Hello" }, { name: "todo.TXT", content: "a\nb" }, { name: "Plan.markdown", content: "x" }]);
  assert.deepEqual(d.skipped, [{ name: "photo.png", reason: REASON_ATTACHMENT }, { name: "a.md.exe", reason: REASON_ATTACHMENT }]);
  assert.deepEqual(reads, []);
}

// 2. Caps: per file, per drop (bytes), per drop (count), in drop order.
{
  const big = await readDroppedFiles([untouchable("big.md", DROP_LIMITS.fileBytes + 1)]);
  assert.deepEqual(big.skipped, [{ name: "big.md", reason: "Too large (1 MB max per file)." }]);
  const mb = "x".repeat(DROP_LIMITS.fileBytes);
  const four = await readDroppedFiles(["a", "b", "c", "d", "e"].map((n) => text(`${n}.md`, mb)));
  assert.deepEqual(four.notes.map((n) => n.name), ["a.md", "b.md", "c.md", "d.md"]);
  assert.deepEqual(four.skipped, [{ name: "e.md", reason: "This drop is too large (4 MB total)." }]);
  const many = await readDroppedFiles(Array.from({ length: 12 }, (_, i) => text(`n${i}.md`, "x")));
  assert.equal(many.notes.length, 10);
  assert.deepEqual(many.skipped.map((s) => s.reason), ["Too many files at once (10 max).", "Too many files at once (10 max)."]);
  assert.deepEqual(reads, []);
}

// 3. UTF-8 only; a leading BOM is not part of the note.
{
  const d = await readDroppedFiles([text("latin1.txt", new Uint8Array([0x63, 0x61, 0x66, 0xe9])), text("bom.md", new Uint8Array([0xef, 0xbb, 0xbf, 0x68, 0x69]))]);
  assert.deepEqual(d.skipped, [{ name: "latin1.txt", reason: "Not a UTF-8 text file." }]);
  assert.deepEqual(d.notes, [{ name: "bom.md", content: "hi" }]);
}

// 4. A folder is reported, never read; a name loses control characters and is capped.
{
  const d = await readDroppedFiles([{ ...untouchable("Drafts.md"), isDirectory: true }, text(`a\u0007b${"z".repeat(200)}.md`, "x")]);
  assert.deepEqual(d.skipped, [{ name: "Drafts.md", reason: "Folders aren't supported." }]);
  assert.equal(d.notes[0]!.name, `a b${"z".repeat(DROP_LIMITS.nameChars - 3)}`);
  assert.deepEqual(reads, []);
}

console.log("Dropped files: filter, caps and UTF-8 checks passed");

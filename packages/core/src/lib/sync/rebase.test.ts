/**
 * H1 — when a refused (409) plain-editor save may rebase and retry once by itself.
 * Pure, so tested in isolation (run:
 * `node --import tsx --test packages/core/src/lib/sync/rebase.test.ts`).
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { sameContentRebase, sendWithRebase, type EditorBase } from "./rebase";

const R1 = "2026-10-02T00:00:01.000Z";
const R2 = "2026-10-02T00:00:02.000Z";
const R3 = "2026-10-02T00:00:03.000Z";
const TEXT = "<p>Notes for Wren's garden workshop. One.</p>";
const sent = { base: R2, content: TEXT };

test("same content under a newer revision (a metadata / path write): rebase onto it", () => {
  assert.equal(sameContentRebase(sent, { updatedAt: R3, content: TEXT }), R3);
});

test("the content changed underneath: a genuine conflict, never retried", () => {
  assert.equal(sameContentRebase(sent, { updatedAt: R3, content: "<p>Edited on Ash's tablet.</p>" }), null);
});

test("the server is still on the revision the save named: a retry could only fail again", () => {
  assert.equal(sameContentRebase(sent, { updatedAt: R2, content: TEXT }), null);
});

test("an older revision with the same content is still a move away from the named base", () => {
  // Not expected from a real server, but never a reason to force: the retry names R1 and the server decides.
  assert.equal(sameContentRebase(sent, { updatedAt: R1, content: TEXT }), R1);
});

test("nothing to learn: no base named, no stored content known, or no usable re-read", () => {
  assert.equal(sameContentRebase({ base: null, content: TEXT }, { updatedAt: R3, content: TEXT }), null);
  assert.equal(sameContentRebase({ base: R2, content: null }, { updatedAt: R3, content: TEXT }), null);
  assert.equal(sameContentRebase(sent, null), null);
  assert.equal(sameContentRebase(sent, { content: TEXT }), null);
  assert.equal(sameContentRebase(sent, { updatedAt: "", content: TEXT }), null);
  assert.equal(sameContentRebase(sent, { updatedAt: 3, content: TEXT }), null);
});

test("empty text is content too: same empty page rebases, emptied page conflicts", () => {
  assert.equal(sameContentRebase({ base: R2, content: "" }, { updatedAt: R3, content: "" }), R3);
  assert.equal(sameContentRebase(sent, { updatedAt: R3, content: "" }), null);
});

// ── sendWithRebase: the whole save sequence, with a fake server and editor ──

class Conflict extends Error {}

/** A fake vault (compare-and-set on `if_updated_at`) and an editor base a re-read can move. */
function rig(opts: { server: { updatedAt: string; content: string }; editor: EditorBase }) {
  const server = { ...opts.server };
  const editor = { ...opts.editor };
  const sent: (string | null)[] = [];
  const hooks: { beforeAnswer?: (n: number) => void; beforeReread?: () => void; reread?: () => { updatedAt: string; content: string } } = {};
  const io = {
    base: () => editor,
    setBase: (b: string) => { editor.base = b; },
    send: async (base: string | null) => {
      sent.push(base);
      hooks.beforeAnswer?.(sent.length);
      if (base !== server.updatedAt) throw new Conflict();
      server.updatedAt = `saved-${sent.length}`;
      return server.updatedAt;
    },
    reread: async () => { const copy = hooks.reread?.() ?? { ...server }; hooks.beforeReread?.(); return copy; },
    isConflict: (e: unknown) => e instanceof Conflict,
  };
  return { server, editor, sent, hooks, io };
}

test("sequence: rebased to the server's revision WHILE the save was in flight → retried, not parked", async () => {
  // The save names R2; the server is already at R3 (same text). Before the 409 comes
  // back, an event re-read rebases the editor to R3 (what remoteAdoption does).
  const r = rig({ server: { updatedAt: R3, content: TEXT }, editor: { base: R2, content: TEXT } });
  r.hooks.beforeAnswer = (n) => { if (n === 1) r.io.setBase(R3); };
  assert.equal(await sendWithRebase(r.io), "saved-2");
  assert.deepEqual(r.sent, [R2, R3]); // the first named its own base; the retry the server's
});

test("sequence: the base never moves backwards past a newer rebase that landed during the re-read", async () => {
  // 409 on R2; the re-read returns R3, but meanwhile a second metadata write (R4) arrived
  // and rebased the editor to R4. The retry names R4, not the re-read's older R3.
  const r = rig({ server: { updatedAt: R3, content: TEXT }, editor: { base: R2, content: TEXT } });
  const R4 = "2026-10-02T00:00:04.000Z";
  r.hooks.beforeReread = () => { r.server.updatedAt = R4; r.io.setBase(R4); };
  assert.equal(await sendWithRebase(r.io), "saved-2");
  assert.deepEqual(r.sent, [R2, R4]);
  assert.equal(r.editor.base, R4);
});

test("sequence: a genuine content conflict is thrown after one send, never retried", async () => {
  const r = rig({ server: { updatedAt: R3, content: "<p>Edited on Ash's tablet.</p>" }, editor: { base: R2, content: TEXT } });
  await assert.rejects(sendWithRebase(r.io), Conflict);
  assert.deepEqual(r.sent, [R2]);
  assert.equal(r.editor.base, R2);
});

test("sequence: a second 409 after the retry is thrown — at most two sends, no loop", async () => {
  const r = rig({ server: { updatedAt: R3, content: TEXT }, editor: { base: R2, content: TEXT } });
  r.hooks.beforeAnswer = (n) => { if (n === 2) r.server.updatedAt = "2026-10-02T00:00:09.000Z"; };
  await assert.rejects(sendWithRebase(r.io), Conflict);
  assert.deepEqual(r.sent, [R2, R3]);
});

test("sequence: other failures and unreadable re-reads are thrown untouched", async () => {
  const r = rig({ server: { updatedAt: R3, content: TEXT }, editor: { base: R2, content: TEXT } });
  const boom = new Error("offline");
  await assert.rejects(sendWithRebase({ ...r.io, send: async () => { throw boom; } }), (e) => e === boom);
  const unreadable = rig({ server: { updatedAt: R3, content: TEXT }, editor: { base: R2, content: TEXT } });
  await assert.rejects(sendWithRebase({ ...unreadable.io, reread: async () => { throw new Error("403"); } }), Conflict);
  assert.deepEqual(unreadable.sent, [R2]);
});

test("sequence: no conflict, one send naming the editor's base", async () => {
  const r = rig({ server: { updatedAt: R2, content: TEXT }, editor: { base: R2, content: TEXT } });
  assert.equal(await sendWithRebase(r.io), "saved-1");
  assert.deepEqual(r.sent, [R2]);
});

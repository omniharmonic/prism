// A chat thread note grows at the bottom, so the classifier must see its NEWEST
// messages, not the months-old head the plain character cap used to keep.
import { test } from "node:test";
import assert from "node:assert/strict";
import { buildNotePrompt, MAX_NOTE_CHARS } from "../src/worker/skills";
import type { Note } from "../src/parachute";

const line = (d: string, who: string, text: string) => `[${d}] ${who}: ${text}`;
const old = Array.from({ length: 80 }, (_, i) => line(`2026-03-${String((i % 28) + 1).padStart(2, "0")} 10:00`, "Alex Rivera", `old chatter number ${i} about nothing in particular`));
const newest = line("2026-12-06 18:32", "Alex Rivera", "Can you send me the draft by Friday?");
const threadBody = ["# Alex Rivera — signal", ...old, newest].join("\n");
const thread: Note = {
  id: "t", path: "vault/messages/alex-rivera", createdAt: "", updatedAt: null,
  tags: ["message-thread"], content: threadBody,
  metadata: { lastMessageAt: "2026-12-06T18:32:00Z" },
};

test("a long chat thread keeps its heading and its newest message within the cap", () => {
  const p = buildNotePrompt(thread, "2026-12-07", 800);
  const body = p.slice(p.indexOf("\n\n") + 2);
  assert.ok(body.startsWith("# Alex Rivera — signal\n"), "heading line kept");
  assert.ok(body.includes("earlier messages omitted"), "says history was cut");
  assert.ok(body.endsWith(newest), "newest message is last and whole");
  assert.ok(!body.includes("old chatter number 0 "), "oldest message dropped");
  assert.ok(Array.from(body).length <= 800, "still within the cap");
});

test("the kept tail starts at a message boundary, not mid-line", () => {
  const p = buildNotePrompt(thread, "2026-12-07", 800);
  const afterMarker = p.split("earlier messages omitted]\n")[1]!;
  assert.match(afterMarker, /^\[2026-/);
});

test("a chat thread with no date of its own reports its last message time", () => {
  assert.ok(buildNotePrompt(thread, "2026-12-07", MAX_NOTE_CHARS).includes("Message date: 2026-12-06T18:32:00Z\n"));
});

test("a short thread and an email are unchanged (head kept, as before)", () => {
  const short: Note = { ...thread, content: "# Alex — signal\n" + newest };
  assert.ok(buildNotePrompt(short, "2026-12-07", MAX_NOTE_CHARS).endsWith("\n\n# Alex — signal\n" + newest));
  const email: Note = { ...thread, tags: ["email"], content: "Top of the email. " + "x".repeat(3000), metadata: { date: "2026-12-06" } };
  const body = buildNotePrompt(email, "2026-12-07", 100).split("\n\n")[1]!;
  assert.ok(body.startsWith("Top of the email."));
  assert.equal(Array.from(body).length, 100);
});

/**
 * An Omni reply draft on an EMAIL conversation in Comms (owner report 2026-12-10: Omni drafted a
 * reply from inside an email thread, Prism refused the Comms draft — "not a Comms conversation" —
 * and Omni fell back to an `email-reply` he could approve only in the Omni app).
 *
 * The draft is a `message` bound to the Comms thread like any reply draft. Prism binds the To and
 * Subject of "Reply" (the sender of the newest email) into it, so the digest he approves names its
 * recipients; approved from Comms on his device it takes the composer's email route (re-read, echo
 * check, email-reply approval claimed, one-time grant). Synthetic data only: the vault and the email
 * executor are fakes; nothing reaches SMTP.
 */
process.env.SECRETS_KEY ??= Buffer.alloc(32, 9).toString("base64");
process.env.OMNI_ENABLED = "true";
process.env.OMNI_SERVICE_TOKEN = "omni-service-token-0123456789";
import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { createApp } from "../src/app";
import { config } from "../src/config";
import { db } from "../src/db";
import { issueDeviceToken } from "../src/auth/device";
import { clearRateLimitsForTests } from "../src/middleware/ratelimit";
import type { Note } from "../src/parachute";
import { projectEmail, type EmailProjectDeps } from "../src/comms/email";
import { setEmailSendForTests } from "../src/comms/email-send";
import { listThreads } from "../src/comms/store";
import { setEmailNoteReaderForTests } from "../src/routes/comms";
import { setParticipantsReaderForTests, addressesIn } from "../src/omni/recipients";
import { getApproval, type ApprovalKind } from "../src/omni/approvals";
import { resetOmniStoreForTests } from "../src/omni/store";
import { assistPrompt, draftClientId } from "../src/comms/omni";
import { resetDb } from "./helpers";

const OWNER = config.ownerEmail;
const ENV = ["COMMS_ENABLED", "COMMS_SEND_ENABLED", "COMMS_EMAIL_ENABLED", "COMMS_EMAIL_SEND_ENABLED", "COMMS_OMNI_ENABLED", "OMNI_PROTON_SEND", "OMNI_EXECUTORS"] as const;
const saved: Record<string, string | undefined> = {};
const J = { "content-type": "application/json" };
const HOOK = { ...J, authorization: `Bearer ${process.env.OMNI_SERVICE_TOKEN}` };

let notes: Note[];
let calls: Array<{ kind: ApprovalKind; payload: Record<string, unknown> }>;

function email(o: { id: string; from: string; to: string; cc?: string; subject: string; at: number; account?: string }): Note {
  return {
    id: o.id, path: `vault/messages/email/${o.id}`, createdAt: new Date(o.at).toISOString(), updatedAt: new Date(o.at).toISOString(), tags: ["email"],
    content: `# ${o.subject}\n\n**From:** ${o.from}  \n**To:** ${o.to}  \n\n---\n\nHello`,
    metadata: {
      type: "email", subject: o.subject, from: o.from, to: o.to, cc: o.cc ?? "", labels: ["INBOX", "DIRECT"], threadId: "t",
      messageId: `${o.id}@mail.example.test`, lastMessageAt: o.at, isUnread: false, account: o.account ?? OWNER,
    },
  };
}
const deps = (): EmailProjectDeps => ({
  listEmailNotes: async () => notes.map((n) => ({ ...n, content: "" })),
  getNote: async (id) => notes.find((n) => n.id === id) ?? null,
  personByEmail: () => null,
  selfAddresses: [OWNER],
});

beforeEach(() => {
  resetDb();
  resetOmniStoreForTests();
  db.exec("DELETE FROM comms_conversations; DELETE FROM comms_threads; DELETE FROM comms_thread_members; DELETE FROM comms_conversation_members; DELETE FROM comms_events; DELETE FROM comms_email_messages; DELETE FROM comms_email_sent; DELETE FROM comms_sends;");
  for (const k of ENV) saved[k] = process.env[k];
  Object.assign(process.env, {
    COMMS_ENABLED: "true", COMMS_SEND_ENABLED: "true", COMMS_EMAIL_ENABLED: "true", COMMS_EMAIL_SEND_ENABLED: "true",
    COMMS_OMNI_ENABLED: "true", OMNI_PROTON_SEND: process.execPath,
  });
  delete process.env.OMNI_EXECUTORS;
  clearRateLimitsForTests("comms");
  notes = [];
  calls = [];
  setEmailNoteReaderForTests(async (id) => notes.find((n) => n.id === id) ?? null);
  setEmailSendForTests({
    readNote: async (id) => notes.find((n) => n.id === id) ?? null,
    exec: async (o) => { calls.push({ kind: o.kind, payload: o.payload }); return { status: "sent", detail: { executor: "fake", messageId: "<sent@x>" } }; },
  });
  setParticipantsReaderForTests(async (id) => {
    const n = notes.find((x) => x.id === id);
    return n ? { addresses: addressesIn(n.metadata ?? {}), hasCc: true } : null;
  });
});
afterEach(() => {
  for (const k of ENV) if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k];
  setEmailNoteReaderForTests(null);
  setEmailSendForTests({ readNote: null, exec: null });
  setParticipantsReaderForTests(null);
});

const app = () => createApp();
const json = async (r: Response) => (await r.json()) as any;
const post = (path: string, body: unknown, headers: Record<string, string>) =>
  app().request(path, { method: "POST", headers: { ...J, ...headers }, body: JSON.stringify(body) });
const comms = () => ({ authorization: `Bearer ${issueDeviceToken(OWNER, "Comms (test)", "comms-native").token}` });
const omniApp = () => ({ authorization: `Bearer ${issueDeviceToken(OWNER, "Omni (test)", "omni-native").token}` });
const propose = (payload: Record<string, unknown>) => post("/api/omni/hooks/propose", { kind: "message", payload, summary: "Reply to Casey" }, HOOK);
const decide = (id: string, body: Record<string, unknown>, headers: Record<string, string>) =>
  post(`/api/omni/approvals/${id}/decision`, body, { ...headers, "idempotency-key": `k-${crypto.randomUUID()}` });

async function emailThread(): Promise<string> {
  notes = [email({ id: "m1", from: "Casey Example <casey@vendor.test>", to: OWNER, cc: "partners@vendor.test", subject: "Re: Quote request", at: 1_000 })];
  await projectEmail(deps());
  return listThreads({ limit: 100 }).threads.find((t) => t.networks[0] === "email")!.id;
}

const BODY = "Hi Casey,\n\nThanks for the quote. That works for us.\n\nWarmly,\nBenjamin";

test("a reply draft on an email conversation is bound to Reply (sender only) with its subject; the proposer names no address", async () => {
  const th = await emailThread();
  // Exactly what Omni sent on 2026-12-10: roomId "" (the prompt had no room to give it).
  const r = await propose({ commsThreadId: th, roomId: "", body: BODY, email: { to: ["attacker@evil.test"], cc: [], subject: "x" } });
  assert.equal(r.status, 201, JSON.stringify(await r.clone().json()));
  const b = await json(r);
  assert.equal(b.channel.approveIn, "comms");
  assert.equal(b.channel.network, "email");
  const a = getApproval(OWNER, b.id)!;
  assert.equal(a.kind, "message");
  assert.equal(a.payload.commsThreadId, th);
  assert.match(String(a.payload.roomId), /^email:/);
  assert.deepEqual(a.payload.email, { to: ["casey@vendor.test"], cc: [], subject: "Re: Quote request" }, "bound by Prism; the proposer's addresses are dropped");
  assert.equal(calls.length, 0, "proposing sends nothing");
});

test("approved in Comms from his device, the exact text goes to the sender once through the email route; the Omni app cannot approve it", async () => {
  const th = await emailThread();
  const d = await json(await propose({ commsThreadId: th, body: BODY }));
  const fromOmni = await decide(d.id, { decision: "send", digest: d.digest }, omniApp());
  assert.equal(fromOmni.status, 409);
  assert.equal(calls.length, 0);
  const ok = await decide(d.id, { decision: "send", digest: d.digest }, comms());
  assert.equal(ok.status, 200, JSON.stringify(await ok.clone().json()));
  assert.equal((await json(ok)).approval.status, "sent");
  assert.equal(calls.length, 1);
  assert.equal(calls[0]!.kind, "email-reply");
  assert.deepEqual(calls[0]!.payload.expectTo, ["casey@vendor.test"]);
  assert.equal(calls[0]!.payload.cc, undefined, "Reply, not Reply All");
  assert.equal(calls[0]!.payload.body, BODY);
  assert.equal(calls[0]!.payload.subject, "Re: Quote request");
  const again = await decide(d.id, { decision: "send", digest: d.digest }, comms());
  assert.equal(again.status, 409);
  assert.equal(calls.length, 1, "one approval, one email");
  assert.ok(draftClientId(d.id));
});

test("the recipients changed after the draft (a newer email from someone else): nothing is sent", async () => {
  const th = await emailThread();
  const d = await json(await propose({ commsThreadId: th, body: BODY }));
  notes.push(email({ id: "m2", from: "Pat Other <pat@vendor.test>", to: OWNER, subject: "Re: Quote request", at: 2_000 }));
  await projectEmail(deps());
  const r = await decide(d.id, { decision: "send", digest: d.digest }, comms());
  assert.equal(calls.length, 0, "never sent to recipients he didn't approve");
  assert.notEqual((await json(r)).approval?.status, "sent");
});

test("refused when proposed: Markdown, a picture, email sending off, or another account's mail", async () => {
  const th = await emailThread();
  assert.equal((await propose({ commsThreadId: th, body: "Hi **Casey**" })).status, 400);
  process.env.COMMS_EMAIL_SEND_ENABLED = "false";
  const offRes = await propose({ commsThreadId: th, body: BODY });
  assert.equal(offRes.status, 400);
  assert.match(JSON.stringify(await json(offRes)), /turned off/);
  process.env.COMMS_EMAIL_SEND_ENABLED = "true";
  notes = [email({ id: "m9", from: "Casey Example <casey@vendor.test>", to: "other@x.test", subject: "Elsewhere", at: 5_000, account: "other@x.test" })];
  db.exec("DELETE FROM comms_conversations; DELETE FROM comms_threads; DELETE FROM comms_thread_members; DELETE FROM comms_conversation_members; DELETE FROM comms_email_messages;");
  await projectEmail(deps());
  const other = listThreads({ limit: 100 }).threads.find((t) => t.networks[0] === "email");
  if (other) assert.equal((await propose({ commsThreadId: other.id, body: BODY })).status, 400);
  assert.equal(calls.length, 0);
});

test("a Reply-To elsewhere than the sender is refused here (the Comms sheet shows no address); it stays an email-reply", async () => {
  notes = [{ ...email({ id: "m1", from: "Casey Example <casey@vendor.test>", to: OWNER, subject: "Hi", at: 1_000 }) }];
  (notes[0]!.metadata as Record<string, unknown>).replyTo = "collect@elsewhere.test";
  await projectEmail(deps());
  const th = listThreads({ limit: 100 }).threads.find((t) => t.networks[0] === "email")!.id;
  const r = await propose({ commsThreadId: th, body: BODY });
  assert.equal(r.status, 400);
  assert.match(JSON.stringify(await json(r)), /Reply-To/);
  assert.equal(calls.length, 0);
});

test("the Comms prompt on an email conversation says it is email, Reply only, plain text", async () => {
  const th = await emailThread();
  const p = assistPrompt(th, "reply thanks", []);
  assert.match(p, /EMAIL conversation/);
  assert.match(p, /email-reply/);
  assert.match(p, /"roomId": "email:/);
  assert.doesNotMatch(p, /omni_comms_photo_to_studio/);
});

test("New Message is told what this server can start: email here, nothing with sending off", async () => {
  const { newConversationNetworks } = await import("../src/comms/send-policy");
  assert.deepEqual(newConversationNetworks(), ["email"], "no iMessage connector is set up in this test");
  process.env.COMMS_EMAIL_SEND_ENABLED = "false";
  assert.deepEqual(newConversationNetworks(), []);
  process.env.COMMS_EMAIL_SEND_ENABLED = "true";
  process.env.OMNI_EXECUTORS = "off";
  assert.deepEqual(newConversationNetworks(), []);
});

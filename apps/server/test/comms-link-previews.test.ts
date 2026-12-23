// Comms link previews (comms/link-previews.ts): a web link in a message gets a preview card
// Prism fetches — only for known senders; a stranger's link is never recorded or fetched. Synthetic data only; DNS is
// stubbed (setResolver) and every upstream answer comes from a canned transport, so nothing
// here touches the internet.
process.env.SECRETS_KEY ??= Buffer.alloc(32, 9).toString("base64");
import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { resetDb } from "./helpers";
import { firstWebLink, senderKnown, linkPreviewsActive } from "../src/comms/link-previews";
import { getNotifySettings, invalidNotifySettingsKey, sanitizeNotifySettings, updateNotifySettings } from "../src/comms/notify-settings";
import { upsertConversation, ensureSingleThread, replaceConversationMembers, getThread, type ConversationRow } from "../src/comms/store";
import type { Message } from "../src/comms/types";
import type { RichText } from "../src/comms/richtext";

const prevFlag = process.env.COMMS_LINK_PREVIEWS_ENABLED;
const prevComms = process.env.COMMS_ENABLED;
beforeEach(() => { resetDb(); process.env.COMMS_ENABLED = "true"; });
afterEach(() => {
  if (prevFlag === undefined) delete process.env.COMMS_LINK_PREVIEWS_ENABLED; else process.env.COMMS_LINK_PREVIEWS_ENABLED = prevFlag;
  if (prevComms === undefined) delete process.env.COMMS_ENABLED; else process.env.COMMS_ENABLED = prevComms;
});

const plain = (s: string): RichText => ({ spans: [{ t: "text", v: s }], plain: s, jumboEmoji: false, truncated: false });

function conv(id: string, over: Partial<ConversationRow> = {}): string {
  upsertConversation({
    id, network: "whatsapp", sourceRef: `!${id}:example.test`, kind: "group", title: `Title ${id}`, titleSource: "room",
    avatar: null, lastEventAt: "2026-11-20T10:00:00.000Z", lastPreview: null, unreadCount: 0, unreadTrusted: false,
    folder: "inbox", pinned: false, muted: false, archived: false, triage: null, accountLabel: null, capabilities: null,
    vaultNoteId: null, ...over,
  });
  return ensureSingleThread(id);
}

function msg(over: Partial<Message> & { senderId?: string; self?: boolean } = {}): Message {
  const { senderId = "@whatsapp_222:example.test", self = false, ...rest } = over;
  return {
    id: "$e1", threadId: "t", channel: { network: "whatsapp" } as never, source: { network: "whatsapp", eventId: "$e1", ref: "$e1" },
    sender: { id: senderId, name: "Someone", avatar: null, isSelf: self, isOmni: false },
    sentAt: "2026-11-20T10:00:00.000Z", body: plain("hi"), attachments: [], linkPreviews: [], reactions: [], delivery: null, redacted: false,
    ...rest,
  } as Message;
}

// ── Task 1: detection, known rule, switch ─────────────────────────────────────────────

test("firstWebLink: a link span wins over a later plain URL", () => {
  const body: RichText = {
    spans: [{ t: "text", v: "see https://b.example/plain " }, { t: "link", href: "https://a.example/span", c: [{ t: "text", v: "here" }] }],
    plain: "see https://b.example/plain here", jumboEmoji: false, truncated: false,
  };
  assert.equal(firstWebLink({ body }), "https://a.example/span");
});

test("firstWebLink: the first http(s) URL of the text, trailing punctuation dropped", () => {
  assert.equal(firstWebLink({ body: plain("see https://a.example/x, and https://b.example") }), "https://a.example/x");
  assert.equal(firstWebLink({ body: plain("(http://a.example/y).") }), "http://a.example/y");
});

test("firstWebLink: refuses userinfo, other schemes, over-long URLs and no body", () => {
  assert.equal(firstWebLink({ body: plain("https://u:p@a.example/x") }), null);
  assert.equal(firstWebLink({ body: plain("ftp://a.example/x javascript:alert(1)") }), null);
  assert.equal(firstWebLink({ body: plain(`https://a.example/${"x".repeat(2049)}`) }), null);
  assert.equal(firstWebLink({ body: null }), null);
  const span: RichText = { spans: [{ t: "link", href: "javascript:alert(1)", c: [] }], plain: "", jumboEmoji: false, truncated: false };
  assert.equal(firstWebLink({ body: span }), null);
});

test("senderKnown: self, a DM with a person, a group member with a person; a stranger is not", () => {
  const dm = conv("dm1", { kind: "dm" });
  const g = conv("g1");
  replaceConversationMembers("g1", [
    { memberId: "@whatsapp_222:example.test", personId: "p_friend" },
    { memberId: "@whatsapp_333:example.test", personId: null },
  ]);
  const group = getThread(g)!;
  assert.equal(senderKnown(group, msg({ self: true })), true);
  assert.equal(senderKnown(group, msg({ senderId: "@WhatsApp_222:example.test" })), true);
  assert.equal(senderKnown(group, msg({ senderId: "@whatsapp_333:example.test" })), false);
  assert.equal(senderKnown(group, msg({ senderId: "@nobody:example.test" })), false);
  const dmThread = { ...getThread(dm)!, personId: "p_friend" };
  assert.equal(senderKnown(dmThread, msg()), true);
  assert.equal(senderKnown({ ...dmThread, personId: undefined }, msg()), false);
  // A BlueBubbles message names its person itself.
  assert.equal(senderKnown(group, msg({ sender: { id: "tel:+15550001111", name: "x", avatar: null, isSelf: false, isOmni: false, personId: "p_x" } })), true);
});

test("the setting: off by default, accepted by the PUT validator, stored", () => {
  assert.equal(sanitizeNotifySettings({}).linkPreviews, false);
  assert.equal(invalidNotifySettingsKey({ linkPreviews: true }), null);
  assert.equal(getNotifySettings().linkPreviews, false);
  updateNotifySettings({ linkPreviews: true });
  assert.equal(getNotifySettings().linkPreviews, true);
});

test("linkPreviewsActive: needs the flag AND the setting", () => {
  delete process.env.COMMS_LINK_PREVIEWS_ENABLED;
  updateNotifySettings({ linkPreviews: true });
  assert.equal(linkPreviewsActive(), false);
  process.env.COMMS_LINK_PREVIEWS_ENABLED = "true";
  assert.equal(linkPreviewsActive(), true);
  updateNotifySettings({ linkPreviews: false });
  assert.equal(linkPreviewsActive(), false);
});

// ── Task 2: marking messages, candidates, folding cached previews ──────────────────────

import { createApp } from "../src/app";
import { config } from "../src/config";
import { db, resolveVaultEntry } from "../src/db";
import { putSecret } from "../src/secrets";
import { makeSession, sessionCookie } from "./helpers";
import { appendEvent } from "../src/comms/store";
import { setCommsReaderForTests, type CommsReader } from "../src/comms/timeline";
import { setLinkPreviewClockForTests, linkUrlHash } from "../src/comms/link-previews";
import type { MatrixEvent } from "../src/worker/matrix";

const ME = "@me:example.test";
const FRIEND = "@whatsapp_222:example.test";
const STRANGER = "@whatsapp_333:example.test";
const session = () => ({ cookie: sessionCookie(makeSession(config.ownerEmail)) });
const json = async (r: Response) => (await r.json()) as any;
const ev = (id: string, n: number, sender: string, content: Record<string, unknown>): MatrixEvent =>
  ({ event_id: id, origin_server_ts: 1_790_000_000_000 + n * 1000, sender, type: "m.room.message", content }) as MatrixEvent;
const text = (body: string) => ({ msgtype: "m.text", body });

/** A group with a friend (person linked) and a stranger; the timeline below. */
function groupWithTimeline(events: MatrixEvent[] = defaultEvents()): string {
  putSecret(resolveVaultEntry(undefined).id, config.ownerEmail, "matrix", JSON.stringify({ homeserver: "https://matrix.example.test", accessToken: "syt_fixture_secret" }));
  const id = conv("g", { sourceRef: "!g:example.test" });
  replaceConversationMembers("g", [{ memberId: FRIEND, personId: "p_friend" }, { memberId: STRANGER, personId: null }]);
  setCommsReaderForTests((): CommsReader => ({
    whoami: async () => ME,
    memberProfiles: async () => ({ [ME]: { name: "Me", avatar: null }, [FRIEND]: { name: "Friend", avatar: null }, [STRANGER]: { name: "Stranger", avatar: null } }),
    timelinePage: async () => ({ chunk: [...events].reverse(), start: "s0", end: null }),
  } as never));
  return id;
}
function defaultEvents(): MatrixEvent[] {
  return [
    ev("$own", 1, ME, text("mine https://own.example/a")),
    ev("$friend", 2, FRIEND, text("look https://friend.example/b")),
    ev("$stranger", 3, STRANGER, text("click https://stranger.example/c")),
    ev("$bridge", 4, FRIEND, { ...text("https://bridge.example/d"), "com.beeper.linkpreviews": [{ matched_url: "https://bridge.example/d", "og:title": "Bridged" }] }),
    ev("$plain", 5, FRIEND, text("no link here")),
  ];
}
function on() {
  process.env.COMMS_LINK_PREVIEWS_ENABLED = "true";
  updateNotifySettings({ linkPreviews: true });
}
async function read(id: string): Promise<Record<string, any>> {
  const r = await createApp().request(`/api/comms/threads/${id}/messages`, { headers: session() });
  assert.equal(r.status, 200);
  return Object.fromEntries((await json(r)).messages.map((m: any) => [m.id, m]));
}
function seedPreview(url: string, status: "ok" | "none", meta: Record<string, unknown> | null = { url, title: "Cached title" }, at = Date.now()) {
  db.prepare(`INSERT INTO comms_link_previews (url_hash, url, meta_json, image_ref, status, fetched_at) VALUES (?, ?, ?, ?, ?, ?)`)
    .run(linkUrlHash(url), url, meta ? JSON.stringify(meta) : null, null, status, at);
}

afterEach(() => { setCommsReaderForTests(null); setLinkPreviewClockForTests(null); });

test("timeline: a known sender's link gets {url, auto: true}; a stranger's gets nothing; bridge previews and email untouched", async () => {
  on();
  const id = groupWithTimeline();
  const m = await read(id);
  assert.deepEqual(m.$own.link, { url: "https://own.example/a", auto: true });
  assert.deepEqual(m.$friend.link, { url: "https://friend.example/b", auto: true });
  assert.equal(m.$stranger.link, undefined);
  assert.deepEqual(m.$stranger.linkPreviews, []);
  assert.equal(m.$bridge.link, undefined);
  assert.equal(m.$bridge.linkPreviews[0].title, "Bridged");
  assert.equal(m.$plain.link, undefined);
  const rows = db.prepare(`SELECT message_id, auto FROM comms_link_candidates ORDER BY message_id`).all();
  assert.deepEqual(rows, [{ message_id: "$friend", auto: 1 }, { message_id: "$own", auto: 1 }]);
});

test("timeline: a stranger's candidate left by an older build is dropped and can no longer be fetched", async () => {
  on(); fetchSetup();
  routes.set("stranger.example/c", html(page("Stranger page")));
  const id = groupWithTimeline();
  // An older build recorded the stranger's link, and the owner even tapped it.
  db.prepare(`INSERT INTO comms_link_candidates (thread_id, message_id, url, auto, tapped_at, at) VALUES (?, ?, ?, 0, ?, ?)`)
    .run(id, "$stranger", "https://stranger.example/c", Date.now(), Date.now());
  for (const tap of [0, 1] as const) {
    const r = await preview(id, "$stranger", tap);
    assert.equal(r.status, 404, `tap=${tap}`);
    assert.equal(r.body.error, "not_found");
  }
  assert.equal(dials.length, 0);
  const m = await read(id);
  assert.equal(m.$stranger.link, undefined);
  assert.equal(getCandidate(id, "$stranger"), null, "the stale row is dropped on the next read");
});

test("timeline: once the stranger is linked to a person note, their link gets a preview", async () => {
  on();
  const id = groupWithTimeline();
  assert.equal((await read(id)).$stranger.link, undefined);
  replaceConversationMembers("g", [{ memberId: FRIEND, personId: "p_friend" }, { memberId: STRANGER, personId: "p_now_known" }]);
  assert.deepEqual((await read(id)).$stranger.link, { url: "https://stranger.example/c", auto: true });
});

test("timeline: flag off or setting off → no link, no candidate, nothing folded", async () => {
  const id = groupWithTimeline();
  seedPreview("https://friend.example/b", "ok");
  updateNotifySettings({ linkPreviews: true });
  delete process.env.COMMS_LINK_PREVIEWS_ENABLED;
  let m = await read(id);
  assert.equal(m.$friend.link, undefined);
  assert.deepEqual(m.$friend.linkPreviews, []);
  process.env.COMMS_LINK_PREVIEWS_ENABLED = "true";
  updateNotifySettings({ linkPreviews: false });
  m = await read(id);
  assert.equal(m.$friend.link, undefined);
  assert.deepEqual(m.$friend.linkPreviews, []);
  assert.equal((db.prepare(`SELECT count(*) AS n FROM comms_link_candidates`).get() as { n: number }).n, 0);
});

test("timeline: a cached preview is folded in for a known sender; a stranger's never is", async () => {
  on();
  const id = groupWithTimeline();
  seedPreview("https://friend.example/b", "ok");
  seedPreview("https://stranger.example/c", "ok");
  seedPreview("https://own.example/a", "none", null);
  const m = await read(id);
  assert.equal(m.$friend.link, undefined);
  assert.deepEqual(m.$friend.linkPreviews, [{ url: "https://friend.example/b", title: "Cached title" }]);
  assert.equal(m.$stranger.link, undefined);
  assert.deepEqual(m.$stranger.linkPreviews, [], "even with the page already cached");
  // A known "no preview" answer: nothing to draw, nothing to load.
  assert.equal(m.$own.link, undefined);
  assert.deepEqual(m.$own.linkPreviews, []);
});

test("timeline: a stale cache row is not folded (the app loads it again)", async () => {
  on();
  const id = groupWithTimeline();
  const t0 = Date.parse("2026-11-20T00:00:00Z");
  seedPreview("https://friend.example/b", "ok", undefined, t0);
  setLinkPreviewClockForTests(() => t0 + 8 * 86_400_000);
  const m = await read(id);
  assert.deepEqual(m.$friend.link, { url: "https://friend.example/b", auto: true });
  assert.deepEqual(m.$friend.linkPreviews, []);
});

test("stream: a live message.created frame carries link too (known sender only)", async () => {
  on();
  const id = groupWithTimeline();
  const live = msg({ id: "$live", threadId: id, senderId: FRIEND, body: plain("new https://live.example/x") });
  const seq = appendEvent("message.created", id, { threadId: id, message: live });
  const res = await createApp().request("/api/comms/stream", { headers: { ...session(), "last-event-id": String(seq - 1) } });
  assert.equal(res.status, 200);
  const reader = res.body!.getReader();
  const dec = new TextDecoder();
  let buf = "";
  while (!buf.includes("message.created")) buf += dec.decode((await reader.read()).value);
  while (!/message\.created[\s\S]*\n\n/.test(buf)) buf += dec.decode((await reader.read()).value);
  await reader.cancel();
  const frame = buf.split("\n\n").find((f) => f.includes("event: message.created"))!;
  const data = JSON.parse(frame.split("\n").find((l) => l.startsWith("data: "))!.slice(6));
  assert.deepEqual(data.message.link, { url: "https://live.example/x", auto: true });
});

// ── Task 3: the fetch route, cache, preview images ────────────────────────────────────

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setResolver, clearDnsNegativeCache } from "../src/media/netguard";
import type { Transport, TransportRequest } from "../src/media/fetcher";
import { configureMedia } from "../src/routes/media";
import { setLinkPreviewTransportForTests } from "../src/comms/link-previews";
import { clearRateLimitsForTests } from "../src/middleware/ratelimit";

const PNG = Buffer.from("89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d4944415478da63f8ffff3f0005fe02fea7d6a4c80000000049454e44ae426082", "hex");
const page = (title: string, image?: string) =>
  Buffer.from(`<!doctype html><html><head><meta property="og:title" content="${title}"><meta property="og:description" content="About ${title}"><meta property="og:site_name" content="Example Site">${image ? `<meta property="og:image" content="${image}">` : ""}</head><body>x</body></html>`);
type Canned = { status?: number; headers?: Record<string, string>; body?: Buffer; hold?: Promise<void> };
const dials: TransportRequest[] = [];
let routes = new Map<string, Canned>();
const canned: Transport = async (req) => {
  dials.push(req);
  const r = routes.get(`${req.host}${req.path}`) ?? { status: 404, body: Buffer.from("nope") };
  if (r.hold) await r.hold;
  const body = r.body ?? Buffer.alloc(0);
  return {
    status: r.status ?? 200,
    headers: { "content-length": String(body.length), ...(r.headers ?? {}) },
    body: (async function* () { yield body; })(),
    destroy() {},
  };
};
const html = (body: Buffer): Canned => ({ headers: { "content-type": "text/html; charset=utf-8" }, body });
let mediaDir = "";
function fetchSetup() {
  clearRateLimitsForTests("comms-link-preview");
  dials.length = 0;
  routes = new Map();
  setResolver(async (h) => (h === "intranet.example" ? ["10.0.0.5"] : h.endsWith(".example") ? ["93.184.216.34"] : Promise.reject(new Error("NXDOMAIN"))));
  clearDnsNegativeCache();
  mediaDir = mkdtempSync(join(tmpdir(), "prism-linkprev-"));
  configureMedia({ cacheDir: mediaDir, transport: canned, timeoutMs: 2000 });
  setLinkPreviewTransportForTests(canned);
}
afterEach(() => {
  setResolver(null);
  configureMedia(null);
  setLinkPreviewTransportForTests(null);
  if (mediaDir) rmSync(mediaDir, { recursive: true, force: true });
  mediaDir = "";
});
async function preview(id: string, mid: string, tap: 0 | 1) {
  const r = await createApp().request(`/api/comms/threads/${id}/messages/${encodeURIComponent(mid)}/link-preview?tap=${tap}`, { headers: session() });
  return { status: r.status, body: await json(r) };
}

test("route: a known sender's link loads without a tap; the image is served through the media token", async () => {
  on(); fetchSetup();
  routes.set("friend.example/b", html(page("Friend page", "https://img.example/p.png")));
  routes.set("img.example/p.png", { headers: { "content-type": "image/png" }, body: PNG });
  const id = groupWithTimeline();
  await read(id);
  const r = await preview(id, "$friend", 0);
  assert.equal(r.status, 200);
  assert.equal(r.body.state, "ready");
  assert.equal(r.body.preview.title, "Friend page");
  assert.equal(r.body.preview.description, "About Friend page");
  assert.equal(r.body.preview.siteName, "Example Site");
  assert.equal(r.body.preview.imageMxc, undefined);
  const img = await createApp().request(`/api/comms/media/${r.body.preview.imageToken}`, { headers: session() });
  assert.equal(img.status, 200);
  assert.equal(img.headers.get("content-type"), "image/png");
  assert.equal(img.headers.get("x-content-type-options"), "nosniff");
  assert.deepEqual(Buffer.from(await img.arrayBuffer()), PNG);
  // The next read folds it in (no link any more).
  const m = await read(id);
  assert.equal(m.$friend.link, undefined);
  assert.equal(m.$friend.linkPreviews[0].title, "Friend page");
  assert.ok(m.$friend.linkPreviews[0].imageToken);
});

test("route: a stranger's link is never fetched, tap or not", async () => {
  on(); fetchSetup();
  routes.set("stranger.example/c", html(page("Stranger page")));
  const id = groupWithTimeline();
  await read(id);
  for (const tap of [0, 1] as const) assert.equal((await preview(id, "$stranger", tap)).status, 404, `tap=${tap}`);
  assert.equal(dials.length, 0);
});

test("route: only a message handed out with that link is ever fetched", async () => {
  on(); fetchSetup();
  const id = groupWithTimeline();
  await read(id);
  assert.equal((await preview(id, "$plain", 1)).status, 404);
  assert.equal((await preview(id, "$nope", 1)).status, 404);
  assert.equal((await preview(conv("other"), "$friend", 1)).status, 404);
  assert.equal(dials.length, 0);
});

test("route: tailnet names and redirects to private addresses are refused, nothing private dialled", async () => {
  on(); fetchSetup();
  const id = groupWithTimeline([
    ev("$ts", 1, FRIEND, text("https://box.tail1234.ts.net/admin")),
    ev("$redir", 2, FRIEND, text("https://hop.example/go")),
    ev("$local", 3, FRIEND, text("https://intranet.example/x")),
  ]);
  routes.set("hop.example/go", { status: 302, headers: { location: "https://intranet.example/secret" } });
  await read(id);
  for (const mid of ["$ts", "$redir", "$local"]) {
    const r = await preview(id, mid, 0);
    assert.equal(r.status, 200, mid);
    assert.equal(r.body.state, "refused", mid);
    assert.equal(r.body.preview, null, mid);
  }
  assert.deepEqual(dials.map((d) => d.host), ["hop.example"]);
});

test("route: not HTML, too large, or an SVG image → no preview / no image", async () => {
  on(); fetchSetup();
  const id = groupWithTimeline([
    ev("$txt", 1, FRIEND, text("https://a.example/t")),
    ev("$big", 2, FRIEND, text("https://a.example/big")),
    ev("$svg", 3, FRIEND, text("https://a.example/svg")),
  ]);
  routes.set("a.example/t", { headers: { "content-type": "text/plain" }, body: Buffer.from("hello") });
  routes.set("a.example/big", html(Buffer.alloc(2 * 1024 * 1024, 0x61)));
  routes.set("a.example/svg", html(page("Svg page", "https://a.example/i.svg")));
  routes.set("a.example/i.svg", { headers: { "content-type": "image/svg+xml" }, body: Buffer.from("<svg xmlns='http://www.w3.org/2000/svg'/>") });
  await read(id);
  assert.equal((await preview(id, "$txt", 0)).body.state, "none");
  assert.equal((await preview(id, "$big", 0)).body.state, "none");
  const svg = await preview(id, "$svg", 0);
  assert.equal(svg.body.state, "ready");
  assert.equal(svg.body.preview.title, "Svg page");
  assert.equal(svg.body.preview.imageToken, undefined);
});

test("route: one fetch per URL — joined while in flight, cached after; a miss is retried after an hour", async () => {
  on(); fetchSetup();
  let release!: () => void;
  const hold = new Promise<void>((r) => { release = r; });
  routes.set("friend.example/b", { ...html(page("Once")), hold });
  const id = groupWithTimeline();
  await read(id);
  const both = Promise.all([preview(id, "$friend", 0), preview(id, "$friend", 0)]);
  while (dials.length === 0) await new Promise((r) => setImmediate(r));
  release();
  const [a, b] = await both;
  assert.equal(a.body.preview.title, "Once");
  assert.equal(b.body.preview.title, "Once");
  assert.equal(dials.length, 1);
  await preview(id, "$friend", 0);
  assert.equal(dials.length, 1);
  // A "none" answer is kept an hour only.
  routes.set("own.example/a", { status: 404 });
  const t0 = Date.now();
  setLinkPreviewClockForTests(() => t0);
  assert.equal((await preview(id, "$own", 0)).body.state, "none");
  const n = dials.length;
  setLinkPreviewClockForTests(() => t0 + 59 * 60_000);
  await preview(id, "$own", 0);
  assert.equal(dials.length, n);
  setLinkPreviewClockForTests(() => t0 + 61 * 60_000);
  await preview(id, "$own", 0);
  assert.equal(dials.length, n + 1);
});

test("route: off → 404 link_preview_disabled; capabilities say whether the server offers it", async () => {
  fetchSetup();
  const id = groupWithTimeline();
  updateNotifySettings({ linkPreviews: true });
  const caps0 = await json(await createApp().request("/api/comms/capabilities", { headers: session() }));
  assert.deepEqual(caps0.linkPreviews, { enabled: false });
  const r = await preview(id, "$friend", 1);
  assert.equal(r.status, 404);
  assert.equal(r.body.error, "link_preview_disabled");
  process.env.COMMS_LINK_PREVIEWS_ENABLED = "true";
  const caps1 = await json(await createApp().request("/api/comms/capabilities", { headers: session() }));
  assert.deepEqual(caps1.linkPreviews, { enabled: true });
});

test("route: rate limited per owner; no URL ever reaches a log line", async () => {
  on(); fetchSetup();
  process.env.COMMS_LINK_PREVIEW_PER_MINUTE = "3";
  const logged: string[] = [];
  const orig = { warn: console.warn, log: console.log, error: console.error };
  console.warn = console.log = console.error = (...a: unknown[]) => { logged.push(a.map(String).join(" ")); };
  try {
    const id = groupWithTimeline();
    await read(id);
    routes.set("friend.example/b", { status: 500 });
    const statuses = [];
    for (let i = 0; i < 4; i++) statuses.push((await preview(id, "$friend", 0)).status);
    assert.deepEqual(statuses, [200, 200, 200, 429]);
  } finally {
    Object.assign(console, orig);
    delete process.env.COMMS_LINK_PREVIEW_PER_MINUTE;
  }
  assert.ok(!logged.some((l) => l.includes("friend.example")), "a URL was logged");
});

// ── Review fixes ──────────────────────────────────────────────────────────────────────

import { markTapped, getCandidate } from "../src/comms/link-previews";

test("review: a preview whose image left the media cache is fetched again, never a dead token", async () => {
  on(); fetchSetup();
  routes.set("friend.example/b", html(page("Friend page", "https://img.example/p.png")));
  routes.set("img.example/p.png", { headers: { "content-type": "image/png" }, body: PNG });
  const id = groupWithTimeline();
  await read(id);
  assert.ok((await preview(id, "$friend", 0)).body.preview.imageToken);
  const n = dials.length;
  // The shared cache lost the image (LRU, another proxy's pressure): a fresh, empty cache.
  const other = mkdtempSync(join(tmpdir(), "prism-linkprev-b-"));
  configureMedia({ cacheDir: other, transport: canned, timeoutMs: 2000 });
  try {
    const m = await read(id);
    assert.deepEqual(m.$friend.link, { url: "https://friend.example/b", auto: true }, "not folded with a dead image");
    const again = await preview(id, "$friend", 0);
    assert.equal(again.body.state, "ready");
    assert.ok(dials.length > n, "fetched again");
    const img = await createApp().request(`/api/comms/media/${again.body.preview.imageToken}`, { headers: session() });
    assert.equal(img.status, 200);
  } finally {
    rmSync(other, { recursive: true, force: true });
  }
});

test("review: a tap is recorded only for the link it was made on (an edit meanwhile is not tapped)", async () => {
  on();
  const id = groupWithTimeline();
  await read(id);
  const before = getCandidate(id, "$friend")!;
  markTapped(id, "$friend", "https://edited.example/other");
  assert.equal(getCandidate(id, "$friend")!.tapped_at, null);
  markTapped(id, "$friend", before.url);
  assert.notEqual(getCandidate(id, "$friend")!.tapped_at, null);
});

test("review: a tap another site started (Sec-Fetch-Site cross-site / same-site) is refused, nothing dialled", async () => {
  on(); fetchSetup();
  routes.set("friend.example/b", html(page("Friend page")));
  const id = groupWithTimeline();
  await read(id);
  for (const site of ["cross-site", "same-site"]) {
    const r = await createApp().request(`/api/comms/threads/${id}/messages/%24friend/link-preview?tap=1`, { headers: { ...session(), "sec-fetch-site": site } });
    assert.equal(r.status, 403, site);
    assert.equal((await json(r)).error, "csrf_refused");
  }
  assert.equal(dials.length, 0);
  assert.equal(getCandidate(id, "$friend")!.tapped_at, null);
  const ok = await createApp().request(`/api/comms/threads/${id}/messages/%24friend/link-preview?tap=1`, { headers: { ...session(), "sec-fetch-site": "same-origin" } });
  assert.equal(ok.status, 200);
});

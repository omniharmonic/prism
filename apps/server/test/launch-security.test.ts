/**
 * What a stranger, or a vault admin who is not the server owner, must not be able to do
 * (pre-launch security review, 2026-12-25): stop the process with one bad WebSocket frame,
 * fill its memory without signing in, become the server owner through an invitation, or
 * guess passwords without limit by changing addresses.
 */
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { createServer, type Server } from "node:http";
import { connect, type AddressInfo, type Socket } from "node:net";
import { randomBytes } from "node:crypto";
import WebSocket from "ws";
import { acl } from "../src/routes/acl";
import { agentApi } from "../src/routes/agent";
import { createApp } from "../src/app";
import { attachCollab, hocuspocus } from "../src/collab";
import { guardCollabSocket, COLLAB_LIMITS, type GuardedSocket } from "../src/collab-socket";
import { config } from "../src/config";
import { contentToDocJsonSync, htmlToMarkdownSync } from "../src/convert/core";
import { createInvite } from "../src/auth/invite";
import { hashPassword } from "../src/auth/password";
import { clientAddress, clearRateLimitsForTests } from "../src/middleware/ratelimit";
import { addGrant, createPublication, ensureUser, getMembershipRole, getUser, setAccount, setMembership, updatePublication } from "../src/db";
import { installFakeVault, makeSession, resetDb, sessionCookie } from "./helpers";

const J = { "content-type": "application/json" };
const ADMIN = "admin@x.co";
const adminCookie = () => {
  ensureUser(ADMIN);
  setMembership("primary", ADMIN, "admin", config.ownerEmail);
  return sessionCookie(makeSession(ADMIN));
};
beforeEach(() => { resetDb(); clearRateLimitsForTests(""); });

// ── the live-editing socket ──

async function withCollab(run: (port: number, server: Server) => Promise<void>): Promise<void> {
  const server = createServer((_q, r) => r.end("ok"));
  const sockets = new Set<Socket>();
  server.on("connection", (s: Socket) => { sockets.add(s); s.on("close", () => sockets.delete(s)); });
  attachCollab(server);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  try {
    await run((server.address() as AddressInfo).port, server);
  } finally {
    hocuspocus.closeConnections();
    for (const s of sockets) s.destroy();
    await new Promise<void>((r) => server.close(() => r()));
  }
}

/** A raw upgrade, so the test can send frames no WebSocket library would. */
function rawUpgrade(port: number, path: string, after?: Buffer): Promise<{ closed: boolean }> {
  return new Promise((resolve) => {
    const s = connect(port, "127.0.0.1", () => {
      s.write(`GET ${path} HTTP/1.1\r\nHost: x\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: ${randomBytes(16).toString("base64")}\r\n\r\n`);
    });
    s.once("data", () => { if (after) s.write(after); });
    s.on("error", () => {});
    s.on("close", () => resolve({ closed: true }));
  });
}

test("collab: a malformed frame closes that socket and the server carries on", async () => {
  await withCollab(async (port) => {
    // Unmasked text frame; then a masked text frame that is not UTF-8.
    for (const bad of [Buffer.from([0x81, 0x01, 0x41]), Buffer.from([0x81, 0x81, 0, 0, 0, 0, 0xff])]) {
      assert.deepEqual(await rawUpgrade(port, "/collab", bad), { closed: true });
    }
    assert.equal(await (await fetch(`http://127.0.0.1:${port}/`)).text(), "ok");
  });
});

test("collab: an upgrade for any other path is closed, not left open", async () => {
  await withCollab(async (port) => {
    assert.deepEqual(await rawUpgrade(port, "/elsewhere"), { closed: true });
  });
});

test("collab: a message over the size limit closes the socket", async () => {
  await withCollab(async (port) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/collab`);
    await new Promise((r) => ws.once("open", r));
    const closed = new Promise<number>((r) => ws.once("close", (code) => r(code)));
    ws.on("error", () => {});
    ws.send(Buffer.alloc(COLLAB_LIMITS.maxMessageBytes + 1));
    assert.ok([1006, 1009].includes(await closed));
  });
});

class FakeSocket extends EventEmitter implements GuardedSocket {
  terminated = false;
  terminate(): void { if (!this.terminated) { this.terminated = true; this.emit("close"); } }
}

test("collab guard: bytes before sign-in are capped, per socket and for all of them together", () => {
  const limits = { ...COLLAB_LIMITS, preAuthBytes: 100, preAuthBytesTotal: 150 };
  const a = new FakeSocket(), b = new FakeSocket(), c = new FakeSocket();
  const signedIn = new FakeSocket();
  const never = () => false;
  const ga = guardCollabSocket(a, { client: "a", established: never, limits })!;
  assert.equal(ga.accept(90), true);
  assert.equal(ga.accept(20), false);
  assert.equal(a.terminated, true, "over its own limit");
  const gb = guardCollabSocket(b, { client: "b", established: never, limits })!;
  const gc = guardCollabSocket(c, { client: "c", established: never, limits })!;
  assert.equal(gb.accept(90), true, "what the closed socket held was given back");
  assert.equal(gc.accept(90), false, "over the limit for everyone together");
  const gs = guardCollabSocket(signedIn, { client: "s", established: () => true, limits })!;
  for (let i = 0; i < 50; i++) assert.equal(gs.accept(90), true, "a signed-in socket is not counted");
  b.terminate(); signedIn.terminate();
});

test("collab guard: one address can hold only so many sockets that never signed in", () => {
  const limits = { ...COLLAB_LIMITS, preAuthSocketsPerClient: 2 };
  let ok = false;
  const open = (client: string) => { const s = new FakeSocket(); return { s, g: guardCollabSocket(s, { client, established: () => ok, limits }) }; };
  const one = open("z"); const two = open("z");
  assert.ok(one.g && two.g);
  assert.equal(open("z").g, null);
  assert.ok(open("y").g, "another address is unaffected");
  one.s.terminate();
  assert.ok(open("z").g, "a closed socket frees its place");
  ok = true;
  two.g!.accept(1);
  assert.ok(open("z").g, "a socket that signed in no longer counts");
});

test("collab guard: a socket that goes quiet without signing in is closed", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"] });
  const quiet = new FakeSocket(), signedIn = new FakeSocket();
  guardCollabSocket(quiet, { client: "q", established: () => false });
  guardCollabSocket(signedIn, { client: "q", established: () => true });
  t.mock.timers.tick(COLLAB_LIMITS.preAuthIdleMs * 2 + 1);
  assert.equal(quiet.terminated, true);
  assert.equal(signedIn.terminated, false);
  signedIn.terminate();
});

// ── becoming the owner ──

test("an admin cannot get an invitation for the server owner's address", async () => {
  const cookie = adminCookie();
  assert.equal(getUser(config.ownerEmail)?.password_hash ?? null, null, "the case that matters: the owner never set a password");
  for (const [path, body] of [["/members", { role: "admin" }], ["/vault/people", { level: "view" }], ["/tags/t/people", { level: "view" }]] as const) {
    const r = await acl.request(path, { method: "PUT", headers: { ...J, cookie }, body: JSON.stringify({ email: config.ownerEmail, ...body }) });
    assert.equal(((await r.json()) as { inviteUrl?: string }).inviteUrl, undefined, path);
  }
  await assert.rejects(createInvite(config.ownerEmail, null, ADMIN));
});

test("an admin is not handed the invitation of a person who already has access somewhere else", async () => {
  const cookie = adminCookie();
  const put = async (email: string) =>
    (await (await acl.request("/members", { method: "PUT", headers: { ...J, cookie }, body: JSON.stringify({ email, role: "member" }) })).json()) as { inviteUrl?: string; invited: boolean };
  assert.ok((await put("new@x.co")).inviteUrl, "a new person: the admin can pass the link on");
  ensureUser("pending@x.co");
  setMembership("other-vault", "pending@x.co", "member", config.ownerEmail);
  const r = await put("pending@x.co");
  assert.equal(r.inviteUrl, undefined);
  assert.equal(r.invited, true, "it is emailed to them instead");
});

test("only the server owner can make, change or remove a vault owner", async () => {
  const cookie = adminCookie();
  const put = (email: string, role: string, who = cookie) =>
    acl.request("/members", { method: "PUT", headers: { ...J, cookie: who }, body: JSON.stringify({ email, role }) });
  assert.equal((await put(ADMIN, "owner")).status, 403);
  assert.equal(getMembershipRole(ADMIN, "primary"), "admin");
  assert.equal((await put("m@x.co", "member")).status, 200, "ordinary roles are still an admin's to give");
  const owner = sessionCookie(makeSession(config.ownerEmail));
  assert.equal((await put("co@x.co", "owner", owner)).status, 200);
  assert.equal((await put("co@x.co", "guest")).status, 403);
  assert.equal((await acl.request("/members/co%40x.co", { method: "DELETE", headers: { cookie } })).status, 403);
  assert.equal(getMembershipRole("co@x.co", "primary"), "owner");
});

test("a vault owner who is not the server owner cannot run agents on the server", async () => {
  ensureUser("co@x.co");
  setMembership("primary", "co@x.co", "owner", config.ownerEmail);
  const r = await agentApi.request("/runs", { headers: { cookie: sessionCookie(makeSession("co@x.co")) } });
  assert.equal(r.status, 403);
});

// ── guessing ──

test("the client address: the proxy's last hop wins over what the client claims", () => {
  const at = (h: Record<string, string>) => clientAddress((n) => h[n]);
  assert.equal(at({ "cf-connecting-ip": "203.0.113.7" }), "203.0.113.7");
  assert.equal(at({ "cf-connecting-ip": "6.6.6.6", "x-forwarded-for": "7.7.7.7, 203.0.113.7" }), "203.0.113.7");
  assert.equal(at({ "x-forwarded-for": "203.0.113.7, 127.0.0.1" }), "203.0.113.7", "a local proxy hop is skipped");
  assert.equal(at({ "x-forwarded-for": "2001:db8:1:2:aaaa::1" }), at({ "x-forwarded-for": "2001:db8:1:2:bbbb::9" }), "one IPv6 network is one client");
  assert.notEqual(at({ "x-forwarded-for": "2001:db8:1:2::1" }), at({ "x-forwarded-for": "2001:db8:1:3::1" }));
  assert.equal(at({}), "unknown");
});

test("password guesses on one account are limited even when every guess comes from a new address", async () => {
  setAccount("victim@x.co", "V", hashPassword("the right passphrase"));
  const app = createApp();
  let n = 0;
  const login = (password: string, email = "victim@x.co") =>
    app.request("/auth/login", { method: "POST", headers: { ...J, "x-forwarded-for": `198.51.${(n >> 8) & 255}.${n++ & 255}` }, body: JSON.stringify({ email, password }) });
  assert.equal((await login("the right passphrase")).status, 200);
  let limited = 0;
  for (let i = 0; i < 120 && !limited; i++) if ((await login("nope nope nope")).status === 429) limited = i;
  assert.ok(limited > 0, "guessing stops");
  assert.equal((await login("nope nope nope", "other@x.co")).status, 401, "another account is unaffected");
});

test("an oversized sign-in body is refused before it is read", async () => {
  const r = await createApp().request("/auth/login", { method: "POST", headers: { ...J, "content-length": "5000000" }, body: JSON.stringify({ email: "a@b.co", password: "x".repeat(4_900_000) }) });
  assert.equal(r.status, 413);
});

// ── what a note can make the server do ──

test("converting a note never fetches an address the note names", async () => {
  const hits: string[] = [];
  const server = createServer((q, r) => { hits.push(q.url ?? ""); r.end(""); });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  try {
    const u = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const html = `<p>kept</p><iframe src="${u}/iframe"></iframe><link rel="stylesheet" href="${u}/css"><script src="${u}/js"></script><img src="${u}/img"><style>@import url(${u}/import)</style><object data="${u}/object"></object>`;
    assert.match(JSON.stringify(contentToDocJsonSync(html)), /kept/);
    assert.match(htmlToMarkdownSync(html), /kept/);
    await new Promise((r) => setTimeout(r, 500));
    assert.deepEqual(hits, []);
  } finally {
    await new Promise<void>((r) => server.close(() => r()));
  }
});

// ── published sites ──

test("a new publication password locks out people who unlocked it with the old one; listings are limited", async () => {
  const fv = installFakeVault();
  try {
    createPublication({ id: "site", resource_type: "tag", resource: "docs", template: "wiki", title: null, home_note_id: null, password_hash: hashPassword("first"), theme: null, expires_at: null, created_by: config.ownerEmail });
    addGrant({ subject_type: "anyone", subject: "*", resource_type: "tag", resource: "docs", level: "view", created_by: "test" });
    const app = createApp();
    const ip = { "x-forwarded-for": "203.0.113.50" };
    const un = await app.request("/api/p/site/auth", { method: "POST", headers: { ...J, ...ip }, body: JSON.stringify({ password: "first" }) });
    const cookie = un.headers.get("set-cookie")!.split(";")[0]!;
    const locked = async () => ((await (await app.request("/api/p/site", { headers: { ...ip, cookie } })).json()) as { locked: boolean }).locked;
    assert.equal(await locked(), false);
    updatePublication("site", { password_hash: hashPassword("second") });
    assert.equal(await locked(), true);
    let status = 200;
    for (let i = 0; i < 300 && status !== 429; i++) status = (await app.request("/api/p/site", { headers: ip })).status;
    assert.equal(status, 429);
    assert.equal((await app.request("/api/p/site", { headers: { "x-forwarded-for": "203.0.113.51" } })).status, 200);
  } finally {
    fv.restore();
  }
});

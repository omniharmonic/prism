/**
 * The limited connector (routes/limited-connector.ts): an AI app signs in with OAuth and reaches the vault with a
 * key the VAULT limits. Pins the whole sign-in as Claude does it, every way to abuse it, and above all that the
 * server's own whole-vault token is never what a request goes out with.
 */
import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash, randomBytes } from "node:crypto";
import { createApp } from "../src/app";
import { config } from "../src/config";
import { db, ensureUser, setUserPassword } from "../src/db";
import { hashPassword } from "../src/auth/password";
import { issueDeviceToken } from "../src/auth/device";
import { issuePat } from "../src/auth/pat";
import { checkLimitedKey, readLimitedKey } from "../src/connect/key";
import * as store from "../src/connect/store";
import { clearRateLimitsForTests } from "../src/middleware/ratelimit";
import { resetDb, makeSession, sessionCookie } from "./helpers";

const OWNER = "owner@test.local";
const PASSWORD = "correct horse battery";
const CLAUDE = "https://claude.ai/api/mcp/auth_callback";
const ORIGIN = "http://localhost:8787";
const jwt = (claims: object) => `e30.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.sig`;
const KEY = jwt({ scope: "vault:default:read", permissions: { grant: "work" } });

const cfg = config as unknown as Record<string, unknown>;
const KNOBS = ["limitedConnectorKeyFile", "limitedConnectorLabel", "limitedConnectorRedirectUris"];
const saved = Object.fromEntries(KNOBS.map((k) => [k, cfg[k]]));
const realFetch = globalThis.fetch;
const dir = mkdtempSync(join(tmpdir(), "prism-limited-"));
process.on("exit", () => rmSync(dir, { recursive: true, force: true }));
const keyFile = join(dir, "limited.key");

let app: ReturnType<typeof createApp>;
let sent: Array<{ url: string; auth: string | null; headers: Headers; body: string; redirect?: string }>;
let answer: () => Response | Promise<Response>;
let ip: string;

const putKey = (token: string, mode = 0o600) => (writeFileSync(keyFile, token + "\n"), chmodSync(keyFile, mode));

beforeEach(() => {
  resetDb();
  clearRateLimitsForTests("auth-change-password");
  putKey(KEY);
  cfg.limitedConnectorKeyFile = keyFile;
  cfg.limitedConnectorLabel = "your work notes";
  ensureUser(OWNER);
  setUserPassword(OWNER, hashPassword(PASSWORD));
  sent = [];
  answer = () => Response.json({ jsonrpc: "2.0", id: 1, result: { tools: [] } }, { headers: { "mcp-session-id": "s1", "set-cookie": "a=b", "x-internal": "1" } });
  globalThis.fetch = (async (url: string, init: RequestInit) => {
    sent.push({ url: String(url), auth: new Headers(init.headers).get("authorization"), headers: new Headers(init.headers), body: Buffer.from(init.body as ArrayBuffer).toString(), redirect: init.redirect });
    return answer();
  }) as typeof fetch;
  app = createApp();
  ip = `10.${randomBytes(3).join(".")}`;
});
afterEach(() => {
  globalThis.fetch = realFetch;
  Object.assign(cfg, saved);
});

const req = (path: string, init: RequestInit = {}) => app.request(path, { ...init, headers: { "cf-connecting-ip": ip, "x-forwarded-for": ip, ...(init.headers as Record<string, string>) } });
const post = (path: string, fields: Record<string, string>, headers: Record<string, string> = {}) =>
  req(path, { method: "POST", body: new URLSearchParams(fields).toString(), headers: { "content-type": "application/x-www-form-urlencoded", ...headers } });
const register = (body: object = { client_name: "Claude", redirect_uris: [CLAUDE] }) =>
  req("/auth/limited/register", { method: "POST", body: JSON.stringify(body), headers: { "content-type": "application/json" } });
const verifier = "v".repeat(50);
const challengeOf = (v: string) => createHash("sha256").update(v).digest("base64url");
const clientId = async (redirects = [CLAUDE]) => ((await (await register({ client_name: "Claude", redirect_uris: redirects })).json()) as { client_id: string }).client_id;
const authorizeUrl = (id: string, over: Record<string, string | null> = {}) => {
  const q: Record<string, string | null> = { response_type: "code", client_id: id, redirect_uri: CLAUDE, code_challenge: challengeOf(verifier), code_challenge_method: "S256", state: "st&1", resource: `${ORIGIN}/mcp/limited`, scope: "notes", ...over };
  return `/auth/limited/authorize?${new URLSearchParams(Object.entries(q).filter((e): e is [string, string] => e[1] !== null))}`;
};
const cookieFrom = (r: Response) => /prism_limited_req=([^;]+)/.exec(r.headers.get("set-cookie") ?? "")?.[1] ?? "";
const hidden = (html: string, name: string) => new RegExp(`name="${name}" value="([^"]*)"`).exec(html)![1]!;

/** Up to the consent page as the signed-in owner. */
async function atConsent(id: string, over: Record<string, string | null> = {}, session = sessionCookie(makeSession(OWNER))) {
  const r = await req(authorizeUrl(id, over), { headers: { cookie: session } });
  const html = await r.text();
  assert.equal(r.status, 200, html);
  const cookie = `${session}; prism_limited_req=${cookieFrom(r)}`;
  const fields = { req: hidden(html, "req"), csrf: hidden(html, "csrf") };
  return { html, cookie, fields, policy: r.headers.get("referrer-policy"), approve: (more: Record<string, string> = {}) => post("/auth/limited/approve", { ...fields, decision: "approve", password: PASSWORD, ...more }, { cookie, origin: ORIGIN, "sec-fetch-site": "same-origin" }) };
}
async function code(id: string, over: Record<string, string | null> = {}) {
  const r = await (await atConsent(id, over)).approve();
  assert.equal(r.status, 302, await r.text());
  return new URL(r.headers.get("location")!).searchParams.get("code")!;
}
const exchange = (id: string, c: string, over: Record<string, string> = {}) =>
  post("/auth/limited/token", { grant_type: "authorization_code", client_id: id, code: c, redirect_uri: CLAUDE, code_verifier: verifier, resource: `${ORIGIN}/mcp/limited`, ...over });
const renew = (id: string, t: string) => post("/auth/limited/token", { grant_type: "refresh_token", client_id: id, refresh_token: t });
type Tokens = { access_token: string; refresh_token: string; expires_in: number; token_type: string };
async function connected() {
  const id = await clientId();
  return { id, ...((await (await exchange(id, await code(id))).json()) as Tokens) };
}
const call = (bearer: string | null, headers: Record<string, string> = {}, body = '{"jsonrpc":"2.0","id":1,"method":"tools/list"}') =>
  req("/mcp/limited", { method: "POST", body, headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...(bearer ? { authorization: `Bearer ${bearer}` } : {}), ...headers } });

test("off without a key file: every address answers 404, and /mcp is as before", async () => {
  cfg.limitedConnectorKeyFile = "";
  for (const p of ["/.well-known/oauth-protected-resource/mcp/limited", "/.well-known/oauth-authorization-server", "/auth/limited", "/auth/limited/authorize", "/auth/limited/continue"]) {
    assert.equal((await req(p)).status, 404, p);
  }
  assert.equal((await register()).status, 404);
  assert.equal((await call("pla_x")).status, 404);
  assert.equal((await post("/auth/limited/token", {})).status, 404);
  const prm = (await (await req("/.well-known/oauth-protected-resource/mcp")).json()) as object;
  assert.ok(!("authorization_servers" in prm), "the full endpoint still advertises no sign-in");
});

test("discovery, as Claude walks it: 401 → resource → authorization server", async () => {
  const r = await call(null);
  assert.equal(r.status, 401);
  const url = /resource_metadata="([^"]+)"/.exec(r.headers.get("www-authenticate")!)![1]!;
  const prm = (await (await req(new URL(url).pathname)).json()) as Record<string, any>;
  assert.equal(prm.resource, `${ORIGIN}/mcp/limited`);
  assert.deepEqual(prm.authorization_servers, [ORIGIN]);
  const as = (await (await req("/.well-known/oauth-authorization-server")).json()) as Record<string, any>;
  assert.equal(as.issuer, ORIGIN);
  assert.deepEqual(as.code_challenge_methods_supported, ["S256"]);
  assert.deepEqual(as.token_endpoint_auth_methods_supported, ["none"]);
  for (const k of ["authorization_endpoint", "token_endpoint", "registration_endpoint", "revocation_endpoint"]) assert.ok(as[k].startsWith(`${ORIGIN}/auth/limited/`), k);
  assert.equal(sent.length, 0, "nobody signed in, nothing asked of the vault");
});

test("the whole way: register, sign in, call, renew, end", async () => {
  const id = await clientId();
  const c = await atConsent(id);
  assert.equal(c.policy, "same-origin", "with no-referrer a browser posts Origin: null, and the write guard refuses it");
  assert.match(c.html, /“Claude”/);
  assert.match(c.html, /<strong>claude\.ai<\/strong>/);
  assert.match(c.html, /read your work notes, and nothing else/);
  const done = await c.approve();
  const back = new URL(done.headers.get("location")!);
  assert.equal(back.origin + back.pathname, CLAUDE);
  assert.equal(back.searchParams.get("state"), "st&1");
  assert.equal(back.searchParams.get("iss"), ORIGIN);
  const res = await exchange(id, back.searchParams.get("code")!);
  assert.equal(res.headers.get("cache-control"), "no-store");
  const t = (await res.json()) as Tokens;
  assert.equal(t.expires_in, 3600);

  const r = await call(t.access_token, { cookie: "prism_session=x", "x-prism-vault": "other", "mcp-protocol-version": "2026-07-28", "x-forwarded-host": "evil" });
  assert.equal(r.status, 200);
  assert.deepEqual(await r.json(), { jsonrpc: "2.0", id: 1, result: { tools: [] } });
  assert.equal(r.headers.get("mcp-session-id"), "s1");
  assert.equal(r.headers.get("x-internal"), null);
  assert.equal(r.headers.get("set-cookie"), null);
  const [s] = sent;
  assert.match(s!.url, /\/vault\/default\/mcp$/);
  assert.equal(s!.auth, `Bearer ${KEY}`);
  assert.equal(s!.redirect, "error");
  assert.equal(s!.headers.get("mcp-protocol-version"), "2026-07-28");
  for (const h of ["cookie", "x-prism-vault", "x-forwarded-host", "x-forwarded-for"]) assert.equal(s!.headers.get(h), null, h);

  const n = (await (await renew(id, t.refresh_token)).json()) as Tokens;
  assert.notEqual(n.refresh_token, t.refresh_token);
  assert.equal((await call(n.access_token)).status, 200);
  assert.equal((await call(t.access_token)).status, 200, "a call under way with the older token still ends well");

  assert.equal((await post("/auth/limited/revoke", { token: n.refresh_token })).status, 200);
  assert.equal((await call(n.access_token)).status, 401);
  assert.equal((await renew(id, n.refresh_token)).status, 400);
  assert.equal((await post("/auth/limited/revoke", { token: "plr_nothing" })).status, 200);
});

test("signed out: through the login and back to the same request", async () => {
  const r = await req(authorizeUrl(await clientId()));
  assert.equal(r.status, 302);
  assert.equal(r.headers.get("location"), `/?next=${encodeURIComponent("/auth/device/continue")}`);
  const cookie = `prism_limited_req=${cookieFrom(r)}`;
  const on = await req("/auth/device/continue", { headers: { cookie } });
  assert.equal(on.headers.get("location"), "/auth/limited/continue");
  const page = await req("/auth/limited/continue", { headers: { cookie: `${cookie}; ${sessionCookie(makeSession(OWNER))}` } });
  assert.match(await page.text(), /Let this app use your work notes\?/);
});

test("only addresses that were allowed AND registered, and never an error sent to another one", async () => {
  for (const u of ["https://evil.example/cb", "https://claude.ai.evil.example/api/mcp/auth_callback", `${CLAUDE}?x=1`, "http://claude.ai/api/mcp/auth_callback", "http://localhost.evil.example/callback", "http://localhost:3118/callback/../x", "http://localhost:99999/callback", "http://user@localhost:3118/callback", "http://192.168.1.4/callback", "javascript:alert(1)", 7, null]) {
    assert.equal((await register({ redirect_uris: [u] })).status, 400, String(u));
  }
  assert.equal((await register({ redirect_uris: [] })).status, 400);
  assert.equal((await register({ redirect_uris: [CLAUDE, "https://evil.example/cb"] })).status, 400);
  assert.equal((await register({})).status, 400);
  const id = await clientId();
  const session = { cookie: sessionCookie(makeSession(OWNER)) };
  for (const over of [{ redirect_uri: "https://evil.example/cb" }, { redirect_uri: "http://localhost:3118/callback" }, { redirect_uri: null }, { client_id: "plc_x.y" }, { client_id: id.slice(0, -2) + "zz" }, { response_type: "token" }, { code_challenge_method: "plain" }, { code_challenge_method: null }, { code_challenge: "short" }, { resource: `${ORIGIN}/mcp` }, { state: "x".repeat(2049) }]) {
    const r = await req(authorizeUrl(id, over as unknown as Record<string, string>), { headers: session });
    assert.equal(r.status, 400, JSON.stringify(over));
    assert.equal(r.headers.get("location"), null);
  }
  // Claude Code: the port is chosen anew each time, the host and path are not.
  const cc = await clientId(["http://localhost/callback"]);
  await atConsent(cc, { redirect_uri: "http://localhost:3118/callback" });
  assert.equal((await req(authorizeUrl(cc, { redirect_uri: "http://127.0.0.1:3118/callback" }), { headers: session })).status, 400);
  cfg.limitedConnectorRedirectUris = ["https://other.example/cb"];
  assert.equal((await register({ redirect_uris: ["https://other.example/cb"] })).status, 201);
});

test("an app's name is a claim, shown as text", async () => {
  const id = ((await (await register({ client_name: '<img src=x onerror="1">\u202Etxt', redirect_uris: [CLAUDE] })).json()) as { client_id: string }).client_id;
  const { html } = await atConsent(id);
  assert.ok(!html.includes("<img"));
  assert.ok(!html.includes("\u202E"));
});

test("approving takes the owner, this browser, the form's own token and the password", async () => {
  const id = await clientId();
  const c = await atConsent(id);
  const refused = async (r: Response | Promise<Response>, status: number, why: RegExp) => {
    const res = await r;
    assert.equal(res.status, status);
    assert.match(await res.text(), why);
  };
  await refused(c.approve({ password: "wrong" }), 403, /not right/);
  await refused(c.approve({ password: "" }), 403, /Type your password/);
  await refused(c.approve({ csrf: "x" }), 403, /Invalid form token/);
  await refused(post("/auth/limited/approve", { ...c.fields, decision: "approve", password: PASSWORD }, { cookie: sessionCookie(makeSession(OWNER)) }), 403, /belong to this browser/);
  await refused(post("/auth/limited/approve", { ...c.fields, decision: "approve", password: PASSWORD }), 401, /not signed in/);
  assert.equal((await post("/auth/limited/approve", { ...c.fields, decision: "approve", password: PASSWORD }, { cookie: c.cookie, "sec-fetch-site": "cross-site" })).status, 403);
  ensureUser("member@test.local");
  const member = sessionCookie(makeSession("member@test.local"));
  await refused(req(authorizeUrl(id), { headers: { cookie: member } }), 403, /Only the owner/);
  await refused(post("/auth/limited/approve", { ...c.fields, decision: "approve", password: PASSWORD }, { cookie: c.cookie.replace(/prism_session=[^;]+/, member) }), 403, /Only the owner/);
  // Still good for the owner, once.
  assert.equal((await c.approve()).status, 302);
  await refused(c.approve(), 400, /already answered/);
  // Five wrong passwords, then not even the right one.
  const d = await atConsent(id);
  for (let i = 0; i < 6; i++) await d.approve({ password: "wrong" });
  await refused(d.approve(), 403, /Too many wrong passwords/);
});

test("cancel goes back to the app with an error and no code", async () => {
  const c = await atConsent(await clientId());
  const u = new URL((await c.approve({ decision: "deny" })).headers.get("location")!);
  assert.equal(u.searchParams.get("error"), "access_denied");
  assert.equal(u.searchParams.get("code"), null);
});

test("an account without a password cannot connect an app", async () => {
  db.prepare("UPDATE users SET password_hash = NULL WHERE email = ?").run(OWNER);
  const r = await (await atConsent(await clientId())).approve();
  assert.equal(r.status, 403);
  assert.match(await r.text(), /no password yet/);
});

test("a code works once, for the app it was made for, with the right verifier, for a minute", async () => {
  const id = await clientId();
  const other = ((await (await register({ client_name: "Other", redirect_uris: [CLAUDE] })).json()) as { client_id: string }).client_id;
  for (const [who, over] of [[other, {}], [id, { code_verifier: "w".repeat(50) }], [id, { redirect_uri: "http://localhost/callback" }]] as Array<[string, Record<string, string>]>) {
    const c = await code(id);
    assert.equal((await exchange(who, c, over)).status, 400);
    assert.equal((await exchange(id, c)).status, 400, "a wrong try burns the code");
  }
  assert.equal((await exchange(id, await code(id), { resource: "https://elsewhere.example" })).status, 400);
  assert.equal((await exchange("plc_a.b", "x")).status, 401);
  const late = await code(id);
  db.prepare("UPDATE limited_codes SET expires_at = ?").run(Date.now() - 1);
  assert.equal((await exchange(id, late)).status, 400);

  const c = await code(id);
  const t = (await (await exchange(id, c)).json()) as Tokens;
  assert.equal((await call(t.access_token)).status, 200);
  assert.equal((await exchange(id, c)).status, 400);
  assert.equal((await call(t.access_token)).status, 401, "a replayed code ends what it made");
  assert.equal((await renew(id, t.refresh_token)).status, 400);
});

test("a renewal token used again later ends the connection; a lost answer does not", async () => {
  const t = await connected();
  const a = (await (await renew(t.id, t.refresh_token)).json()) as Tokens;
  const again = await renew(t.id, t.refresh_token);
  assert.equal(again.status, 200, "asked again at once: the answer was lost");
  db.prepare("UPDATE limited_tokens SET replaced_at = replaced_at - ? WHERE replaced_at IS NOT NULL").run(store.REPLAY_GRACE_MS + 1);
  const r = await renew(t.id, t.refresh_token);
  assert.equal(r.status, 400);
  assert.equal(((await r.json()) as { error: string }).error, "invalid_grant");
  assert.equal((await call(a.access_token)).status, 401);
  assert.equal((await renew(t.id, a.refresh_token)).status, 400);
  assert.equal((await renew(await clientId(["http://localhost/callback"]), (await connected()).refresh_token)).status, 400, "another app's token");
});

test("two answers to one renewal: the second to be used ends the connection", async () => {
  const t = await connected();
  const a = (await (await renew(t.id, t.refresh_token)).json()) as Tokens;
  const b = (await (await renew(t.id, t.refresh_token)).json()) as Tokens;
  assert.equal((await renew(t.id, b.refresh_token)).status, 200);
  assert.equal((await renew(t.id, a.refresh_token)).status, 400);
  assert.equal((await call(b.access_token)).status, 401);
});

test("strangers at the same address cannot lock the app out, and send no body before they are known", async () => {
  const t = await connected();
  for (let i = 0; i < 25; i++) await call("junk");
  assert.equal((await call("junk")).status, 429);
  assert.equal((await call(t.access_token)).status, 200);
  ip = "10.9.9.9";
  const big = "x".repeat(9 * 1024 * 1024);
  assert.equal((await call(null, {}, big)).status, 401);
  assert.equal((await call(t.access_token, {}, big)).status, 413);
});

test("times: an hour, 90 idle days, a year at most", async () => {
  const t = await connected();
  const now = Date.now();
  assert.ok(store.verifyAccess(t.access_token, now + store.ACCESS_TTL_MS - 5000));
  assert.equal(store.verifyAccess(t.access_token, now + store.ACCESS_TTL_MS + 1), null);
  db.prepare("UPDATE limited_tokens SET expires_at = ? WHERE kind = 'access'").run(now - 1);
  const r = await call(t.access_token);
  assert.equal(r.status, 401);
  assert.match(r.headers.get("www-authenticate")!, /error="invalid_token"/);
  let token = t.refresh_token;
  for (let day = 80; day < 365; day += 80) token = store.refresh(token, t.id, now + day * 86_400_000)!.refreshToken;
  assert.equal(store.refresh(token, t.id, now + 366 * 86_400_000), null);
});

test("no other credential opens it, and its token opens nothing else", async () => {
  const t = await connected();
  const session = sessionCookie(makeSession(OWNER));
  sent = [];
  for (const b of [t.refresh_token, issuePat({ email: OWNER, vaultId: "primary", scope: "write" }).token, issueDeviceToken(OWNER, "x", "prism-native").token, config.parachuteToken, KEY]) {
    assert.equal((await call(b)).status, 401);
  }
  assert.equal((await call(null, { cookie: session })).status, 401);
  assert.equal(sent.length, 0);
  for (const b of [t.access_token, t.refresh_token]) {
    const h = { authorization: `Bearer ${b}`, "content-type": "application/json" };
    assert.equal((await req("/mcp", { method: "POST", body: "{}", headers: h })).status, 401);
    assert.deepEqual(await (await req("/api/notes", { headers: h })).json(), await (await req("/api/notes")).json(), "no more than an anonymous visitor");
    assert.ok([401, 403].includes((await req("/acl/members", { headers: h })).status));
    assert.equal((await req("/auth/devices", { headers: h })).status, 401);
  }
  assert.equal(sent.length, 0, "nothing reached the vault");
});

test("without a usable limited key it answers 503 and NEVER uses the server's own token", async () => {
  const t = await connected();
  sent = [];
  const bad: Array<[string, () => void]> = [
    ["missing", () => rmSync(keyFile)],
    ["readable by others", () => putKey(KEY, 0o644)],
    ["the server's own", () => putKey(config.parachuteToken)],
    ["whole vault", () => putKey(jwt({ scope: "vault:default:read" }))],
    ["empty limit", () => putKey(jwt({ scope: "vault:default:read", permissions: { grant: "" } }))],
    ["tag-limited", () => putKey(jwt({ scope: "vault:default:read", permissions: { grant: "a", scoped_tags: ["a"] } }))],
    ["admin", () => putKey(jwt({ scope: "vault:default:admin", permissions: { grant: "a" } }))],
    ["expired", () => putKey(jwt({ scope: "vault:default:read", exp: 1, permissions: { grant: "a" } }))],
    ["not a key", () => putKey("hello")],
  ];
  for (const [what, breakIt] of bad) {
    putKey(KEY);
    breakIt();
    assert.equal((await call(t.access_token)).status, 503, what);
  }
  rmSync(keyFile, { force: true });
  const real = join(dir, "real.key");
  writeFileSync(real, KEY, { mode: 0o600 });
  symlinkSync(real, keyFile);
  assert.equal((await call(t.access_token)).status, 503, "a link");
  assert.equal(sent.length, 0);
  rmSync(keyFile);
  putKey(KEY);
  assert.equal((await call(t.access_token)).status, 200, "a new key works at once");
  assert.equal(checkLimitedKey(jwt({ scope: "vault:default:write", permissions: { grant: "a" } })).ok, true);
  assert.equal(readLimitedKey("").ok, false);
});

test("trouble at the vault is said as trouble, not as a sign-in problem", async () => {
  const t = await connected();
  for (const status of [401, 403]) {
    answer = () => new Response("secret detail", { status });
    const r = await call(t.access_token);
    assert.equal(r.status, 503);
    assert.ok(!(await r.text()).includes("secret detail"));
  }
  answer = () => Promise.reject(new Error("connect failed"));
  assert.equal((await call(t.access_token)).status, 502);
  answer = () => new Response("data: {}\n\n", { headers: { "content-type": "text/event-stream" } });
  const s = await call(t.access_token);
  assert.equal(s.headers.get("content-type"), "text/event-stream");
  assert.equal(await s.text(), "data: {}\n\n");
  assert.equal((await call(t.access_token, { origin: "https://evil.example" })).status, 403);
  for (const method of ["GET", "DELETE"]) assert.equal((await req("/mcp/limited", { method, headers: { authorization: `Bearer ${t.access_token}` } })).status, 405);
});

test("the owner sees the connections and ends one; nobody else can", async () => {
  const t = await connected();
  const session = sessionCookie(makeSession(OWNER));
  const html = await (await req("/auth/limited", { headers: { cookie: session } })).text();
  assert.match(html, /<strong>Claude<\/strong>/);
  assert.match(html, /claude\.ai · since/);
  const fields = { id: hidden(html, "id"), csrf: hidden(html, "csrf") };
  assert.equal((await req("/auth/limited")).status, 401);
  ensureUser("member@test.local");
  const member = { cookie: sessionCookie(makeSession("member@test.local")) };
  assert.equal((await req("/auth/limited", { headers: member })).status, 403);
  assert.equal((await post("/auth/limited/end", fields, member)).status, 403);
  assert.equal((await post("/auth/limited/end", { ...fields, csrf: "x" }, { cookie: session })).status, 403);
  assert.equal((await call(t.access_token)).status, 200);
  assert.equal((await post("/auth/limited/end", fields, { cookie: session })).status, 303);
  assert.equal((await call(t.access_token)).status, 401);
  assert.match(await (await req("/auth/limited", { headers: { cookie: session } })).text(), /No app is connected/);
});

test("nothing secret is stored: only hashes", async () => {
  const t = await connected();
  const all = JSON.stringify(["limited_requests", "limited_codes", "limited_connections", "limited_tokens"].map((x) => db.prepare(`SELECT * FROM ${x}`).all()));
  for (const s of [t.access_token, t.refresh_token, KEY, PASSWORD]) assert.ok(!all.includes(s));
});

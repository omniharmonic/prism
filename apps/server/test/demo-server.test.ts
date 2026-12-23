/**
 * The App Review demo server kit (scripts/demo-server/): the seed and the wipe, run against the
 * REAL app over the fake vault — the same HTTP calls the kit makes on the demo host — plus the
 * guards that keep it away from production, and the personal-data rules for its content.
 */
import { test, beforeEach, afterEach, after } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { homedir, tmpdir, userInfo } from "node:os";
import { spawnSync } from "node:child_process";
import { dirname, join, resolve } from "node:path";
import { createApp } from "../src/app";
import { config } from "../src/config";
import { db, getUser, listMemberships } from "../src/db";
import { setHostKeyForTests } from "../src/auth/local-signin";
import { resetLocalSigninLimitsForTests } from "../src/routes/local-signin";
import { verifyPassword } from "../src/auth/password";
import { installFakeVault, resetDb, type FakeVault } from "./helpers";
import { issueDeviceToken } from "../src/auth/device";
import { buildEmailDeps } from "../src/comms/project-deps";
import { projectEmail } from "../src/comms/email";
import { listThreads } from "../src/comms/store";
import { clearRateLimitsForTests } from "../src/middleware/ratelimit";

const ROOT = resolve(import.meta.dirname, "../../..");
const KIT = join(ROOT, "scripts/demo-server");
// Loaded by path (plain .mjs, outside the server's TypeScript project).
const lib: any = await import(join(KIT, "seed-lib.mjs"));
const content: any = await import(join(KIT, "content.mjs"));

const KEY = "demo-host-key-0123456789abcdefghijklmnopqrstuv";
const BASE = `http://127.0.0.1:${config.port}`;
const REVIEWER = { email: "app-review@example.com", name: "App Review" };

const COMMS_ENV = ["COMMS_ENABLED", "COMMS_EMAIL_ENABLED", "COMMS_SEND_ENABLED", "COMMS_EMAIL_SEND_ENABLED", "BLUEBUBBLES_ENABLED", "OMNI_ENABLED"] as const;
const savedEnv: Record<string, string | undefined> = {};

let fv: FakeVault;
let app: ReturnType<typeof createApp>;
let calls: Array<{ method: string; path: string }> = [];
/** fetch → the app in-process, as a loopback connection (what the kit's calls are on the demo host). */
const fetchApp = (async (url: string, init: RequestInit = {}) => {
  const u = new URL(url);
  calls.push({ method: (init.method ?? "GET").toUpperCase(), path: u.pathname });
  return app.request(url, init, { incoming: { socket: { remoteAddress: "127.0.0.1" } } });
}) as unknown as typeof fetch;

beforeEach(() => {
  resetDb();
  db.exec("DELETE FROM local_signin_links");
  fv = installFakeVault();
  app = createApp();
  setHostKeyForTests(KEY);
  resetLocalSigninLimitsForTests();
  calls = [];
  for (const k of COMMS_ENV) savedEnv[k] = process.env[k];
});
afterEach(() => {
  fv.restore();
  for (const k of COMMS_ENV) if (savedEnv[k] === undefined) delete process.env[k]; else process.env[k] = savedEnv[k];
});
after(() => setHostKeyForTests(null));

test("seed: sample pages + a reviewer MEMBER (not owner/admin) with edit on the vault, password set, signs in", async () => {
  const r = await lib.seedDemo({ fetch: fetchApp, base: BASE, hostKey: KEY, reviewer: REVIEWER });
  assert.equal(r.reviewerCreated, true);
  assert.equal(typeof r.password, "string");
  assert.ok(r.password.length >= 20);
  const notes = [...fv.notes.values()];
  assert.equal(notes.length, content.sampleNotes().length);
  assert.ok(notes.every((n) => n.tags?.includes(content.SAMPLE_TAG)));
  assert.ok(notes.some((n) => n.metadata?.prism_type === "database"));
  assert.equal(listMemberships("primary").find((m) => m.email === REVIEWER.email)?.role, "member");
  assert.ok(verifyPassword(r.password, getUser(REVIEWER.email)?.password_hash));

  // The reviewer signs in with email + password and sees the sample workspace (not the owner passthrough).
  const login = await fetchApp(`${BASE}/auth/login`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ email: REVIEWER.email, password: r.password }) });
  assert.equal(login.status, 200);
  const cookie = /prism_session=[^;]+/.exec(login.headers.get("set-cookie") ?? "")?.[0];
  assert.ok(cookie);
  const me = (await (await fetchApp(`${BASE}/auth/me`, { headers: { cookie: cookie! } })).json()) as { isOwner?: boolean };
  assert.equal(me.isOwner, false);
  const list = (await (await fetchApp(`${BASE}/api/notes`, { headers: { cookie: cookie! } })).json()) as Array<{ path: string; _caps?: string[] }>;
  assert.ok(list.some((n) => n.path === "Welcome"), "the reviewer sees the welcome page");
  assert.ok(list.every((n) => n._caps?.includes("edit")), "and may edit it");
  // Never the owner's token path: every call was loopback HTTP with a session.
  assert.ok(calls.some((c) => c.path === "/auth/local/link") && calls.some((c) => c.path === "/auth/local/signin"));
});

test("seed again: idempotent pages, the existing reviewer keeps their password", async () => {
  const first = await lib.seedDemo({ fetch: fetchApp, base: BASE, hostKey: KEY, reviewer: REVIEWER });
  const hash = getUser(REVIEWER.email)?.password_hash;
  const second = await lib.seedDemo({ fetch: fetchApp, base: BASE, hostKey: KEY, reviewer: REVIEWER });
  assert.equal(second.reviewerCreated, false);
  assert.equal(second.password, undefined);
  assert.equal(getUser(REVIEWER.email)?.password_hash, hash);
  assert.equal(fv.notes.size, content.sampleNotes().length, "no duplicates");
  assert.ok(first.password);
});

test("wipe: every note goes (the reviewer's own pages too), then the sample comes back", async () => {
  await lib.seedDemo({ fetch: fetchApp, base: BASE, hostKey: KEY, reviewer: REVIEWER });
  fv.put({ id: "mine", path: "Untitled", content: "<p>made by the reviewer</p>", tags: [] });
  const r = await lib.seedDemo({ fetch: fetchApp, base: BASE, hostKey: KEY, reviewer: REVIEWER, wipe: true });
  assert.equal(r.wiped, content.sampleNotes().length + 1);
  assert.ok(![...fv.notes.values()].some((n) => n.path === "Untitled"));
  assert.equal(fv.notes.size, content.sampleNotes().length);
});

test("dry run against the server: health only — no sign-in link, no write", async () => {
  const lines: string[] = [];
  const r = await lib.seedDemo({ fetch: fetchApp, base: BASE, hostKey: "", reviewer: REVIEWER, dryRun: true, wipe: true, log: (s: string) => lines.push(s) });
  assert.equal(r.dryRun, true);
  assert.deepEqual([...new Set(calls.map((c) => `${c.method} ${c.path}`))].sort(), ["GET /health"]);
  assert.equal(fv.notes.size, 0);
  assert.ok(lines.some((l) => /delete EVERY note/.test(l)) && lines.some((l) => /write Welcome/.test(l)));
});

test("a wrong host key gets nothing", async () => {
  await assert.rejects(lib.seedDemo({ fetch: fetchApp, base: BASE, hostKey: "wrong-key-0123456789abcdefghijklmnop", reviewer: REVIEWER }), /refused a sign-in link \(HTTP 401/);
  assert.equal(fv.notes.size, 0);
});

test("guards: production ports, non-loopback targets and a demo .env pointing at production are refused", () => {
  for (const p of [1939, 1940, 8787]) assert.match(lib.baseProblem(`http://127.0.0.1:${p}`), /PRODUCTION/);
  assert.match(lib.baseProblem("https://demo.example.com"), /loopback/);
  assert.match(lib.baseProblem("http://10.0.0.5:18787"), /loopback/);
  assert.equal(lib.baseProblem("http://127.0.0.1:18787"), null);
  const ok = { PORT: "18787", PARACHUTE_URL: "http://127.0.0.1:18940", PARACHUTE_HUB_ORIGIN: "http://127.0.0.1:18939", PARACHUTE_HOME: "/x/parachute" };
  assert.equal(lib.demoEnvProblem(ok), null);
  assert.match(lib.demoEnvProblem({ ...ok, PORT: "8787" }), /production port/);
  assert.match(lib.demoEnvProblem({ ...ok, PARACHUTE_URL: "http://127.0.0.1:1940" }), /PRODUCTION/);
  assert.match(lib.demoEnvProblem({ ...ok, PARACHUTE_HUB_ORIGIN: undefined }), /not set/);
  assert.match(lib.demoEnvProblem({ ...ok, PARACHUTE_HOME: "" }), /PARACHUTE_HOME/);
});

// The scanner is private tooling (left out of the public snapshot), so the public repo skips this.
test("the kit holds no personal data: the public-snapshot patterns find nothing in it (content included)", { skip: !existsSync(join(ROOT, "scripts/public-snapshot/scan.mjs")) && "public-snapshot scanner not in this checkout" }, () => {
  const scan = readFileSync(join(ROOT, "scripts/public-snapshot/scan.mjs"), "utf8");
  const list = (name: string) => {
    const body = new RegExp(`const ${name} = \\[([\\s\\S]*?)\\];`).exec(scan)?.[1] ?? "";
    return [...body.matchAll(/"((?:[^"\\]|\\.)*)"/g)].map((m) => m[1]!.replace(/\\\\/g, "\\"));
  };
  const patterns = [...list("PERSONAL"), ...list("IDENTITY")];
  assert.ok(patterns.length >= 8, "read the scan's patterns");
  const re = new RegExp(patterns.join("|"));
  const files = readdirSync(KIT).filter((f) => !f.startsWith("."));
  assert.ok(files.length >= 6);
  for (const f of files) {
    const text = readFileSync(join(KIT, f), "utf8");
    const hit = text.split("\n").findIndex((l) => re.test(l));
    assert.equal(hit, -1, `${f}:${hit + 1} matches a personal-data pattern`);
  }
  const rendered = JSON.stringify(content.sampleNotes());
  assert.doesNotMatch(rendered, re);
  // Sample addresses and links stay on reserved example domains.
  for (const m of rendered.matchAll(/https?:\/\/([^/"<\s]+)/g)) assert.match(m[1]!, /(^|\.)example\.(com|org|net)$/);
});

test("the kit's shell scripts pass shellcheck", { skip: !hasShellcheck() && "shellcheck not installed" }, () => {
  const scripts = readdirSync(KIT).filter((f) => f.endsWith(".sh")).map((f) => join(KIT, f));
  assert.ok(scripts.length >= 2);
  const r = spawnSync("shellcheck", ["-x", ...scripts], { encoding: "utf8", cwd: KIT });
  assert.equal(r.status, 0, r.stdout + r.stderr);
});

function hasShellcheck(): boolean {
  return spawnSync("shellcheck", ["--version"]).status === 0;
}

test("wipe only: every note goes, nothing is written, no account is made", async () => {
  await lib.seedDemo({ fetch: fetchApp, base: BASE, hostKey: KEY, reviewer: REVIEWER });
  const r = await lib.seedDemo({ fetch: fetchApp, base: BASE, hostKey: KEY, reviewer: { email: "other@example.com", name: "x" }, wipeOnly: true });
  assert.equal(r.wiped, content.sampleNotes().length);
  assert.equal(fv.notes.size, 0);
  assert.ok(!getUser("other@example.com"));
});

/** install.sh / reset.sh dry runs with a throwaway settings file and stand-in binaries. */
function kitDryRun(script: string, overrides: Record<string, string> = {}) {
  const home = mkdtempSync(join(tmpdir(), "demo-kit-"));
  for (const bin of ["bundle/bin/prism", "bundle/runtime/node/bin/node", "bun/parachute", "bun/parachute-vault"]) {
    mkdirSync(join(home, dirname(bin)), { recursive: true });
    writeFileSync(join(home, bin), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  }
  const settings: Record<string, string> = {
    DEMO_USER: userInfo().username, DEMO_PREFIX: `${home}/PrismDemo/Host`, DEMO_PARACHUTE_HOME: `${home}/PrismDemo/parachute`,
    DEMO_SERVER_PORT: "28787", DEMO_HUB_PORT: "28939", DEMO_VAULT_PORT: "28940", DEMO_VAULT_NAME: "demo",
    DEMO_HOST: "demo.example.com", DEMO_OWNER_EMAIL: "demo-owner@example.com", DEMO_REVIEWER_EMAIL: "app-review@example.com", DEMO_REVIEWER_NAME: "App Review",
    DEMO_BUNDLE: `${home}/bundle`, PARACHUTE_BIN: `${home}/bun/parachute`, PARACHUTE_VAULT_BIN: `${home}/bun/parachute-vault`, DEMO_PARACHUTE_LABEL: "test.prism-demo.parachute",
    ...overrides,
  };
  writeFileSync(join(home, "demo.env"), Object.entries(settings).map(([k, v]) => `${k}="${v}"`).join("\n") + "\n");
  if (script === "reset.sh") {
    mkdirSync(`${home}/PrismDemo/Host`, { recursive: true });
    writeFileSync(`${home}/PrismDemo/Host/.prism-host`, "");
  }
  const r = spawnSync("bash", [join(KIT, script), "--dry-run"], {
    encoding: "utf8",
    env: { PATH: process.env.PATH, HOME: home, DEMO_ENV: join(home, "demo.env"), DEMO_ALLOW_ADMIN: "1" },
  });
  return { status: r.status, out: r.stdout + r.stderr, home };
}

const macOnly = { skip: process.platform !== "darwin" && "macOS only" };

test("install.sh --dry-run: the whole plan on its own ports and prefix, nothing created", macOnly, () => {
  const r = kitDryRun("install.sh");
  assert.equal(r.status, 0, r.out);
  assert.match(r.out, /write \S+\/hub\/run\/hub\.port = 28939/);
  assert.match(r.out, /parachute-vault create demo --no-mirror --json/);
  assert.match(r.out, /auth set-password/);
  assert.match(r.out, /launchctl bootstrap gui\/\d+ \S+test\.prism-demo\.parachute\.plist/);
  assert.match(r.out, /prism install --prefix \S+PrismDemo\/Host --owner-email demo-owner@example\.com --port 28787 --app-origin https:\/\/demo\.example\.com --parachute external --parachute-url http:\/\/127\.0\.0\.1:28940 /);
  assert.match(r.out, /token mint --prefix/);
  // Stock hub 0.7.x snaps the vault to its canonical 1940 unless another services.json row holds
  // it (found on the Mini, 2026-11-05): the placeholder is planned BEFORE the hub agent starts.
  const reserve = r.out.indexOf("reserves the canonical vault port (1940");
  assert.ok(reserve >= 0, "the canonical vault port is reserved in services.json");
  assert.match(r.out, /keeps parachute-vault on :28940/);
  assert.ok(reserve < r.out.indexOf("launchctl bootstrap"), "reserved before the hub starts");
  assert.doesNotMatch(r.out, /:(1939|1940|8787)\b/);
  assert.ok(!existsSync(join(r.home, "PrismDemo")), "a dry run creates nothing");
});

test("install.sh refuses: another user, production ports, a prefix outside the home, ~/.parachute, a port twice", macOnly, () => {
  assert.match(kitDryRun("install.sh", { DEMO_USER: "someone-else" }).out, /run this as the demo macOS user/);
  for (const [k, v] of [["DEMO_SERVER_PORT", "8787"], ["DEMO_HUB_PORT", "1939"], ["DEMO_VAULT_PORT", "1940"]] as const) {
    const r = kitDryRun("install.sh", { [k]: v });
    assert.equal(r.status, 4);
    assert.match(r.out, /PRODUCTION port/);
  }
  assert.match(kitDryRun("install.sh", { DEMO_PREFIX: "/tmp/elsewhere" }).out, /must be inside/);
  assert.match(kitDryRun("install.sh", { DEMO_PARACHUTE_HOME: `${homedir()}/.parachute` }).out, /must be inside|its own folder/);
  assert.match(kitDryRun("install.sh", { DEMO_HUB_PORT: "28940" }).out, /used twice/);
});

test("reset.sh --dry-run: wipe, stop, move the database aside, start, seed — in that order", macOnly, () => {
  const r = kitDryRun("reset.sh");
  assert.equal(r.status, 0, r.out);
  const order = ["--wipe-only", "stop --prefix", "mv \\S+prism-server\\.db ", "start --prefix", "seed\\.mjs --prefix \\S+\\n"].map((p) => r.out.search(new RegExp(p)));
  assert.ok(order.every((i) => i >= 0), r.out);
  assert.deepEqual([...order].sort((a, b) => a - b), order);
});

// ── Comms sample inbox (the Comms iPhone app's App Review) ───────────────────────────────────────

const commsNotes = (now = Date.now(), ownerEmail = "demo-owner@example.com") => content.commsNotes({ now, ownerEmail }) as any[];

test("comms content: 6+ conversations, group + unread + low-priority, example.com only, times relative to the seed", () => {
  const emails = commsNotes().filter((n) => n.tags.includes("email"));
  const threads = new Map<string, any[]>();
  for (const n of emails) threads.set(n.metadata.threadId, [...(threads.get(n.metadata.threadId) ?? []), n]);
  assert.ok(threads.size >= 6 && threads.size <= 10, `${threads.size} conversations`);
  assert.ok([...threads.values()].some((t) => t.length >= 3), "a longer conversation");
  assert.ok(emails.some((n) => n.metadata.isUnread === true) && emails.some((n) => n.metadata.isUnread === false), "some unread, some read");
  assert.ok(emails.some((n) => n.metadata.labels.includes("BULK")) && emails.some((n) => n.metadata.labels.includes("TRANSACTIONAL")), "automated mail files under Low priority");
  assert.ok(emails.some((n) => String(n.metadata.from).includes("demo-owner@example.com")), "the owner has replied somewhere");
  assert.ok(emails.every((n) => n.metadata.account === "demo-owner@example.com" && n.tags.includes(content.SAMPLE_TAG)));
  // Every address is on example.com (or a subdomain); no phone numbers other than 555 ones appear.
  for (const a of JSON.stringify(emails).matchAll(/[\w.+-]+@([\w.-]+)/g)) assert.match(a[1]!, /(^|\.)example\.com$/);
  for (const n of emails) assert.doesNotMatch(n.content.split("\n---\n")[1] ?? "", /\+?\d[\d ()-]{8,}\d/, "no phone-like numbers in the mail text");
  // Relative to the seed time: seeded a day later, everything moves a day later.
  const a = commsNotes(1_800_000_000_000), b = commsNotes(1_800_000_000_000 + 86_400_000);
  assert.equal(b[b.length - 1].metadata.lastMessageAt - a[a.length - 1].metadata.lastMessageAt, 86_400_000);
  assert.ok(emails.every((n) => n.metadata.lastMessageAt <= Date.now() && n.metadata.lastMessageAt > Date.now() - 10 * 86_400_000));
  // The correspondents have people notes carrying their address (the strong key that links a thread to a person).
  const people = commsNotes().filter((n) => n.tags.includes("person"));
  const sample = content.sampleNotes().filter((n: any) => n.tags.includes("person")).concat(people);
  for (const addr of ["alice.example@example.com", "theo.marsh@example.com", "juniper.vale@example.com", "mira.chen@example.com"]) {
    assert.ok(sample.some((n: any) => n.metadata.email === addr), `person note for ${addr}`);
  }
});

test("comms: the seeded notes project into a real Comms inbox (people linked, group, unread, low), nothing leaves the vault", async () => {
  Object.assign(process.env, { COMMS_ENABLED: "true", COMMS_EMAIL_ENABLED: "true" });
  delete process.env.COMMS_SEND_ENABLED; delete process.env.COMMS_EMAIL_SEND_ENABLED;
  const hosts = new Set<string>();
  const inner = globalThis.fetch;
  globalThis.fetch = ((input: any, init?: any) => {
    hosts.add(new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url).host);
    return inner(input, init);
  }) as typeof fetch;
  db.exec("DELETE FROM comms_conversations; DELETE FROM comms_threads; DELETE FROM comms_thread_members; DELETE FROM comms_conversation_members; DELETE FROM comms_events; DELETE FROM comms_email_messages; DELETE FROM comms_email_sent; DELETE FROM comms_sends;");
  clearRateLimitsForTests("comms");
  await lib.seedDemo({ fetch: fetchApp, base: BASE, hostKey: KEY, reviewer: REVIEWER, ownerEmail: config.ownerEmail });

  const deps = await buildEmailDeps();
  assert.ok(deps);
  const r = await projectEmail(deps!);
  assert.ok(r.conversations >= 6);
  const threads = listThreads({ limit: 100 }).threads;
  assert.equal(threads.length, r.conversations);
  const by = (title: string) => threads.find((t) => t.title === title);
  assert.ok(by("Mira Chen")?.personId, "a known correspondent links to a person note");
  assert.equal(by("Mira Chen")?.unread.count, 1);
  assert.equal(by("Juniper Vale")?.kind, "group", "the trail-crew thread names several people");
  assert.ok(threads.some((t) => t.folder === "low"), "newsletters / receipts file under Low priority");
  assert.ok(threads.filter((t) => t.folder === "inbox").length >= 5 && threads.some((t) => t.unread.count > 0));
  assert.ok(threads.every((t) => t.channels.every((c) => c.network === "email")));

  // As the owner (the only Comms user), on the app's device token: read a conversation, then try to send.
  const device = { authorization: `Bearer ${issueDeviceToken(config.ownerEmail, "Comms (test)", "comms-native").token}` };
  const th = by("Mira Chen")!;
  const msgs = (await (await createApp().request(`/api/comms/threads/${th.id}/messages`, { headers: device })).json()) as any;
  assert.ok(msgs.messages.length >= 3);
  assert.equal(msgs.messages[1].sender.isSelf, true, "the owner's own reply shows as 'me'");
  const detail = (await (await createApp().request(`/api/comms/threads/${th.id}`, { headers: device })).json()) as any;
  assert.equal(detail.capabilities.send, false, "the composer is told sending is unavailable");
  const J = { "content-type": "application/json", ...device };
  const send = await createApp().request(`/api/comms/threads/${th.id}/messages`, { method: "POST", headers: J, body: JSON.stringify({ clientId: crypto.randomUUID(), text: "hello", email: { mode: "reply" } }) });
  assert.equal(send.status, 403);
  assert.equal(((await send.json()) as any).error, "send_disabled");
  const react = await createApp().request(`/api/comms/threads/${th.id}/messages/${msgs.messages[0].id}/reactions`, { method: "POST", headers: J, body: JSON.stringify({ clientId: crypto.randomUUID(), key: "👍" }) });
  assert.ok(react.status === 403 || react.status === 409, `a reaction is refused (${react.status})`);
  assert.equal((db.prepare("SELECT COUNT(*) AS n FROM comms_email_sent").get() as { n: number }).n, 0, "nothing was stored as sent");
  assert.equal((db.prepare("SELECT COUNT(*) AS n FROM comms_sends").get() as { n: number }).n, 0);
  // The only host anything talked to is the (fake) vault / this app: no mail server, no bridge.
  assert.deepEqual([...hosts].filter((h) => !/^(127\.0\.0\.1|localhost|vault\.test)(:\d+)?$/.test(h)), [], "no request left the machine");
});

test("guards: a demo install that could send (Comms, email, iMessage, Omni, push) is refused", () => {
  const ok = { PORT: "18787", PARACHUTE_URL: "http://127.0.0.1:18940", PARACHUTE_HUB_ORIGIN: "http://127.0.0.1:18939", PARACHUTE_HOME: "/x/parachute", COMMS_ENABLED: "true", COMMS_EMAIL_ENABLED: "true", COMMS_SEND_ENABLED: "false" };
  assert.equal(lib.demoEnvProblem(ok), null);
  for (const k of ["COMMS_SEND_ENABLED", "COMMS_EMAIL_SEND_ENABLED", "BLUEBUBBLES_ENABLED", "OMNI_ENABLED", "COMMS_NOTIFY_ENABLED"]) {
    assert.match(lib.demoEnvProblem({ ...ok, [k]: "true" }), new RegExp(`${k} is switched on`), k);
  }
});

test("comms owner login (opt-in): the owner gets a password once; a second seed leaves it; off by default", async () => {
  const off = await lib.seedDemo({ fetch: fetchApp, base: BASE, hostKey: KEY, reviewer: REVIEWER });
  assert.equal(off.ownerPassword, undefined);
  assert.ok(!getUser(config.ownerEmail)?.password_hash);
  const on = await lib.seedDemo({ fetch: fetchApp, base: BASE, hostKey: KEY, reviewer: REVIEWER, commsOwnerLogin: true, ownerEmail: config.ownerEmail });
  assert.equal(on.ownerLoginCreated, true);
  assert.ok(verifyPassword(on.ownerPassword, getUser(config.ownerEmail)?.password_hash));
  const login = await fetchApp(`${BASE}/auth/login`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ email: config.ownerEmail, password: on.ownerPassword }) });
  assert.equal(login.status, 200);
  const again = await lib.seedDemo({ fetch: fetchApp, base: BASE, hostKey: KEY, reviewer: REVIEWER, commsOwnerLogin: true, ownerEmail: config.ownerEmail });
  assert.equal(again.ownerLoginCreated, false);
  assert.equal(again.ownerPassword, undefined);
  assert.ok(verifyPassword(on.ownerPassword, getUser(config.ownerEmail)?.password_hash));
});

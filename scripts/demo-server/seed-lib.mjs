// The reviewer demo server's seed and wipe, over the demo Prism Server's own HTTP API.
// Dependency-free; every network call goes through an injected `fetch`, so
// apps/server/test/demo-server.test.ts runs it against the real app over the fake vault.
//
// How it signs in: exactly like `prism signin` — the host key the demo server wrote into its
// own data folder (readable only by the demo macOS user) buys a one-time owner sign-in link on
// loopback, and the link is spent on loopback for an owner session. No token is copied, nothing
// is enabled on the server for this (it works with TRUST_LOCAL off), and nothing secret is printed except
// the reviewer's new password, once.
import { randomBytes } from "node:crypto";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { DEFAULT_OWNER_EMAIL, SAMPLE_TAG, sampleNotes } from "./content.mjs";

/** The production Parachute hub, vault and Prism Server ports. The demo never talks to them. */
export const PRODUCTION_PORTS = Object.freeze([1939, 1940, 8787]);
const LOOPBACK = new Set(["127.0.0.1", "localhost", "[::1]"]);
/** A real Hermes' ports (its API server and its webhook listener): the demo assistant is never there. */
export const HERMES_PORTS = Object.freeze([8642, 8643]);

/** A demo install's config/.env as an object (the last assignment wins; one pair of quotes stripped). */
export function parseEnvFile(text) {
  const out = {};
  for (const line of text.split("\n")) {
    const t = line.trim();
    if (!t || t.startsWith("#")) continue;
    const eq = t.indexOf("=");
    if (eq <= 0) continue;
    let v = t.slice(eq + 1).trim();
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
    out[t.slice(0, eq).trim()] = v;
  }
  return out;
}

/** Why `base` is not a demo server address this script may talk to — or null. */
export function baseProblem(base) {
  let u;
  try {
    u = new URL(base);
  } catch {
    return `${base} is not a URL`;
  }
  if (u.protocol !== "http:" || !LOOPBACK.has(u.hostname)) return `${base}: the seed talks only to the demo server on loopback (http://127.0.0.1:<port>)`;
  const port = Number(u.port || 80);
  if (PRODUCTION_PORTS.includes(port)) return `port ${port} is a PRODUCTION port (${PRODUCTION_PORTS.join(", ")}); the demo server must run on its own port`;
  return null;
}

/** Why a demo install's settings are unsafe — or null. `env` = the demo install's config/.env. */
export function demoEnvProblem(env) {
  const port = Number(env.PORT);
  if (!Number.isInteger(port) || port < 1024) return "PORT is not set in the demo install's .env";
  if (PRODUCTION_PORTS.includes(port)) return `the demo server's PORT ${port} is a production port`;
  for (const key of ["PARACHUTE_URL", "PARACHUTE_HUB_ORIGIN"]) {
    if (!env[key]) return `${key} is not set in the demo install's .env (the demo runs its own Parachute)`;
    let u;
    try {
      u = new URL(env[key]);
    } catch {
      return `${key} is not a URL`;
    }
    const p = Number(u.port || (u.protocol === "https:" ? 443 : 80));
    if (PRODUCTION_PORTS.includes(p)) return `${key} points at port ${p}, a PRODUCTION Parachute/Prism port`;
  }
  if (!env.PARACHUTE_HOME) return "PARACHUTE_HOME is not set in the demo install's .env";
  // The demo must not be able to send or fetch anything outside: no Comms sending (Matrix-bridged,
  // email), no iMessage connector, no live actions. (The seed's sample inbox is read-only.)
  const on = (key) => /^(true|1|yes|on)$/i.test((env[key] ?? "").trim());
  for (const key of ["COMMS_SEND_ENABLED", "COMMS_EMAIL_SEND_ENABLED", "BLUEBUBBLES_ENABLED", "COMMS_NOTIFY_ENABLED", "ACTIONS_EMAIL_ENABLED", "ACTIONS_CALENDAR_ENABLED", "ACTIONS_MATRIX_ENABLED"]) {
    if (on(key)) return `${key} is switched on in the demo install's .env; the demo server must not send anything`;
  }
  if (!on("OMNI_ENABLED")) return null;
  const omni = omniProblem(env);
  return omni ? `OMNI_ENABLED is switched on in the demo install's .env, but ${omni}` : null;
}

/**
 * Omni may be on in the demo ONLY in front of the scripted assistant (omni-agent.mjs) and with
 * every executor off, so that approving a draft can never send it. Everything is required
 * explicitly: a missing switch is a refusal, never "off by default".
 */
function omniProblem(env) {
  let u;
  try {
    u = new URL(env.OMNI_HERMES_URL ?? "");
  } catch {
    return "OMNI_HERMES_URL is not set to the demo assistant (http://127.0.0.1:<port>)";
  }
  const port = Number(u.port);
  if (u.protocol !== "http:" || u.hostname !== "127.0.0.1" || !port || u.pathname !== "/") return "OMNI_HERMES_URL must be the demo assistant on http://127.0.0.1:<port>";
  if (PRODUCTION_PORTS.includes(port)) return `OMNI_HERMES_URL points at port ${port}, a PRODUCTION Parachute/Prism port`;
  if (HERMES_PORTS.includes(port)) return `OMNI_HERMES_URL points at port ${port}, a real Hermes' port`;
  for (const key of ["OMNI_EXECUTORS", "OMNI_ACTION_APPROVALS", "OMNI_COMMAND_APPROVALS"]) {
    if ((env[key] ?? "").trim().toLowerCase() !== "off") return `${key} is not "off"; approving a draft in the demo must never send or run anything`;
  }
  for (const key of ["OMNI_PROTON_SEND", "OMNI_TWEET_SEND", "OMNI_HERMES_KEY_ENV"]) if (env[key]) return `${key} is set; the demo has no sender and no other agent`;
  for (const key of ["OMNI_HERMES_KEY", "OMNI_SERVICE_TOKEN"]) if ((env[key] ?? "").length < 32) return `${key} is missing or too short (install.sh makes one)`;
  // Without it the server answers 403 to every hook, and the assistant's sample drafts never appear.
  if (/^https:/i.test(env.APP_ORIGIN ?? "") && env.TRUST_LOCAL !== "true") return "TRUST_LOCAL is not \"true\": a server with an https address then refuses the assistant's drafts (run install.sh)";
  // Without it only the FIRST device can sign in: every later one waits for an earlier device's approval.
  if (env.OMNI_DEMO_SIGN_IN !== "true") return "OMNI_DEMO_SIGN_IN is not \"true\": a reviewer's sign-in would wait for approval on a device they do not have (run install.sh)";
  return null;
}

/** Where the demo server keeps its host key (the server's own rule, scripts/lib/local-signin-client.ts). */
export function hostKeyFile(env, configDir) {
  const abs = (p) => (isAbsolute(p) ? p : resolve(configDir, p));
  if (env.HOST_KEY_FILE !== undefined) return env.HOST_KEY_FILE.trim() ? abs(env.HOST_KEY_FILE.trim()) : null;
  const db = env.DB_PATH ?? "./prism-server.db";
  if (!db || db === ":memory:" || db.startsWith("file:")) return null;
  return join(dirname(abs(db)), "host-signin.key");
}

/** A reviewer password: 24 characters from 18 random bytes (the server needs ≥ 10). */
export function generatePassword() {
  return randomBytes(18).toString("base64url");
}

export function isEmail(s) {
  return typeof s === "string" && /^[^\s@<>()",;:]+@[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+$/.test(s) && s.length <= 254;
}

function client(fetchFn, base, cookie) {
  return async (method, path, body) => {
    const r = await fetchFn(`${base}${path}`, {
      method,
      // Every write says JSON, also a bodiless DELETE: Prism Server ≤ 0.9.0's cross-site write guard
      // read a bodiless request without Content-Length as an untyped body (415), and fetch can
      // send no Content-Length: 0 on a DELETE. A JSON type with no body passes every version.
      headers: { ...(cookie ? { cookie } : {}), ...(body !== undefined || (method !== "GET" && method !== "HEAD") ? { "content-type": "application/json" } : {}) },
      body: body === undefined ? undefined : JSON.stringify(body),
      redirect: "manual",
    });
    let json = null;
    try {
      json = await r.json();
    } catch {
      json = null;
    }
    return { status: r.status, json, headers: r.headers };
  };
}

/** Is the demo server up? `{live, vault}` from /health?live=1 and /health. */
export async function health({ fetch: fetchFn, base }) {
  const call = client(fetchFn, base);
  const live = await call("GET", "/health?live=1").catch(() => ({ status: 0 }));
  const full = await call("GET", "/health").catch(() => ({ status: 0 }));
  return { live: live.status === 200, vault: full.status === 200 };
}

/** An owner session on loopback, through the host key (the `prism signin` path). Returns a Cookie header. */
export async function ownerSession({ fetch: fetchFn, base, hostKey }) {
  const mint = await fetchFn(`${base}/auth/local/link`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${hostKey}` },
    body: "{}",
    redirect: "manual",
  });
  const body = await mint.json().catch(() => ({}));
  if (mint.status !== 201 || typeof body.url !== "string") throw new Error(`the demo server refused a sign-in link (HTTP ${mint.status}${body.error ? `, ${body.error}` : ""})`);
  // Spend it at OUR base (the same server), never at whatever host the link names.
  const token = new URL(body.url).searchParams.get("token") ?? "";
  const spent = await fetchFn(`${base}/auth/local/signin?token=${encodeURIComponent(token)}`, { redirect: "manual" });
  const setCookie = typeof spent.headers.getSetCookie === "function" ? spent.headers.getSetCookie().join("\n") : (spent.headers.get("set-cookie") ?? "");
  const sid = /prism_session=([^;\s]+)/.exec(setCookie)?.[1];
  if (!sid) throw new Error(`the sign-in link did not give a session (HTTP ${spent.status})`);
  return `prism_session=${sid}`;
}

/** Delete EVERY note in the demo vault (the reviewer's pages too). Returns the count. */
export async function wipeVault({ fetch: fetchFn, base, cookie, log = () => {} }) {
  const call = client(fetchFn, base, cookie);
  let deleted = 0;
  for (let pass = 0; pass < 20; pass++) {
    const list = await call("GET", "/api/notes?include_content=false&limit=1000");
    if (list.status !== 200 || !Array.isArray(list.json)) throw new Error(`could not list the demo vault (HTTP ${list.status})`);
    if (!list.json.length) return deleted;
    for (const n of list.json) {
      const r = await call("DELETE", `/api/notes/${encodeURIComponent(n.id)}`);
      if (r.status >= 300 && r.status !== 404) throw new Error(`could not delete a note (HTTP ${r.status}${r.json?.error ? `, ${r.json.error}` : ""})`);
      deleted++;
    }
    log(`  deleted ${deleted} note(s)`);
  }
  throw new Error("the demo vault still lists notes after 20 passes");
}

/** Create (or bring back) the sample notes. Idempotent: an existing page at the path is updated in place. */
export async function seedContent({ fetch: fetchFn, base, cookie, notes = sampleNotes(), ids, log = () => {} }) {
  const call = client(fetchFn, base, cookie);
  let n = 0;
  for (const note of notes) {
    const r = await call("POST", "/api/notes", { ...note, if_exists: "update" });
    if (r.status >= 300) throw new Error(`could not write "${note.path}" (HTTP ${r.status}${r.json?.error ? `, ${r.json.error}` : ""})`);
    ids?.set(note.path, r.json?.id);
    n++;
  }
  log(`  ${n} sample page(s) written (tag ${SAMPLE_TAG})`);
  return n;
}

/**
 * The reviewer: a workspace MEMBER (not an admin, not the owner — so App Review can try
 * Settings → Account → Delete account) with edit access to the whole demo vault. A new
 * account gets `password`; an existing account is left alone (its password unchanged).
 */
export async function ensureReviewer({ fetch: fetchFn, base, cookie, email, name, password }) {
  if (!isEmail(email)) throw new Error(`reviewer email "${email}" is not an email address`);
  const call = client(fetchFn, base, cookie);
  const member = await call("PUT", "/acl/workspace/members", { email, vaultId: "primary", role: "member" });
  if (member.status !== 200) throw new Error(`could not make the reviewer a member (HTTP ${member.status}${member.json?.error ? `, ${member.json.error}` : ""})`);
  const access = await call("PUT", "/acl/workspace/access", { email, vaultId: "primary", level: "edit" });
  if (access.status !== 200) throw new Error(`could not give the reviewer access (HTTP ${access.status}${access.json?.error ? `, ${access.json.error}` : ""})`);
  if (!member.json?.inviteUrl) return { created: false };
  const token = new URL(member.json.inviteUrl).searchParams.get("token") ?? "";
  const reg = await client(fetchFn, base)("POST", "/auth/register", { token, name, password });
  if (reg.status !== 200) throw new Error(`could not register the reviewer account (HTTP ${reg.status}${reg.json?.error ? `, ${reg.json.error}` : ""})`);
  return { created: true };
}

/**
 * Comms runs only for the SERVER OWNER (routes/comms guard), and the reviewer is a workspace member
 * (so Prism's "Delete account" can be tried). For the Comms app review the owner therefore gets a
 * password too — opt-in (`commsOwnerLogin`), printed once, never stored. An owner that already has
 * a password keeps it (409 password_exists).
 */
export async function ensureOwnerLogin({ fetch: fetchFn, base, cookie, password }) {
  const r = await client(fetchFn, base, cookie)("POST", "/auth/set-password", { password, name: "Demo Owner" });
  if (r.status === 200) return { created: true };
  if (r.status === 409) return { created: false };
  throw new Error(`could not set the owner's password (HTTP ${r.status}${r.json?.error ? `, ${r.json.error}` : ""})`);
}

/**
 * What the Omni app shows: cards for two sample emails (the loopback hook a real agent uses) and two
 * routines (the owner's own route). `content` = omni-content.mjs. The sample drafts are the demo
 * assistant's own (omni-agent.mjs). A second seed changes nothing: a card has one per email, and a
 * routine is made only when none has its name.
 */
export async function seedOmni({ fetch: fetchFn, base, cookie, serviceToken, ids, content, log = () => {} }) {
  const call = client(fetchFn, base, cookie);
  const notes = new Map();
  for (const [path, id] of ids) {
    if (!path.startsWith("Messages/Email/")) continue;
    const r = await call("GET", `/api/notes/${encodeURIComponent(id)}`);
    if (r.status === 200 && r.json?.updatedAt) notes.set(path, { id, updatedAt: r.json.updatedAt });
  }
  const note = (path) => notes.get(path) ?? (() => { throw new Error(`the sample email ${path} could not be read back`); })();
  const why = (r) => `HTTP ${r.status}${r.json?.error ? `, ${r.json.error}` : ""}${r.json?.detail ? `: ${r.json.detail}` : ""}`;
  const cards = content.omniCards({ note });
  for (const card of cards) {
    const res = await fetchFn(`${base}/api/omni/hooks/cards`, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${serviceToken}` }, body: JSON.stringify(card), redirect: "manual" });
    const r = { status: res.status, json: await res.json().catch(() => null) };
    if (r.status >= 300) throw new Error(`could not add the card "${card.headline}" (${why(r)})`);
  }
  const have = await call("GET", "/api/omni/jobs");
  if (have.status !== 200) throw new Error(`the demo assistant does not answer (${why(have)}); see omni-demo-agent.log`);
  const names = new Set(have.json.jobs.map((j) => j.name));
  for (const job of content.omniJobs) {
    if (names.has(job.name)) continue;
    const r = await fetchFn(`${base}/api/omni/jobs`, { method: "POST", headers: { cookie, "content-type": "application/json", "idempotency-key": `demo-${randomBytes(12).toString("hex")}` }, body: JSON.stringify(job), redirect: "manual" });
    if (r.status !== 201) throw new Error(`could not add the routine "${job.name}" (${why({ status: r.status, json: await r.json().catch(() => null) })})`);
  }
  log(`  Omni: ${cards.length} card(s), ${content.omniJobs.length} routine(s)`);
}

/** The whole seed. `wipe` first deletes every note (the reset path). Returns what was done; the password only when an account was created. */
export async function seedDemo({ fetch: fetchFn, base, hostKey, reviewer, ownerEmail = DEFAULT_OWNER_EMAIL, commsOwnerLogin = false, omni = null, wipe = false, wipeOnly = false, dryRun = false, log = () => {} }) {
  if (wipeOnly) wipe = true;
  const problem = baseProblem(base);
  if (problem) throw new Error(problem);
  const h = await health({ fetch: fetchFn, base });
  if (!h.live) throw new Error(`the demo server does not answer at ${base} (prism start --prefix <demo prefix>)`);
  if (!h.vault) throw new Error("the demo server answers, but its vault does not (check the demo Parachute agent)");
  // `omni`: {content: omni-content.mjs, serviceToken} — the Omni app's samples too (DEMO_OMNI=1).
  const notes = [...sampleNotes({ ownerEmail }), ...(omni ? omni.content.omniNotes() : [])];
  if (dryRun) {
    log(`dry run: ${base} is up (vault reachable). The real run would:`);
    log("  sign in as the demo owner with the demo server's host key (loopback, one-time link)");
    if (wipe) log("  delete EVERY note in the demo vault");
    if (wipeOnly) return { dryRun: true, notes: 0 };
    for (const n of notes) log(`  write ${n.path}${n.metadata?.prism_type === "database" ? " (database)" : ""}`);
    log(`  reviewer ${reviewer.email}: workspace member + edit on the demo vault; a NEW account gets a generated password, printed once`);
    if (omni) log("  Omni: two cards and two routines (the demo assistant adds its own sample drafts)");
    if (commsOwnerLogin) log(`  Comms: the owner ${ownerEmail} gets a password too (Comms is owner-only); printed once`);
    return { dryRun: true, notes: notes.length };
  }
  const cookie = await ownerSession({ fetch: fetchFn, base, hostKey });
  const wiped = wipe ? await wipeVault({ fetch: fetchFn, base, cookie, log }) : 0;
  if (wipeOnly) return { dryRun: false, wiped, written: 0, reviewerCreated: false };
  const ids = new Map();
  const written = await seedContent({ fetch: fetchFn, base, cookie, notes, ids, log });
  // Before any account is made: a password is shown once, so nothing that can fail comes after it.
  if (omni) await seedOmni({ fetch: fetchFn, base, cookie, serviceToken: omni.serviceToken, ids, content: omni.content, log });
  const password = generatePassword();
  const r = await ensureReviewer({ fetch: fetchFn, base, cookie, email: reviewer.email, name: reviewer.name, password });
  const out = { dryRun: false, wiped, written, reviewerCreated: r.created, ...(r.created ? { password } : {}) };
  if (commsOwnerLogin) {
    const ownerPassword = generatePassword();
    const o = await ensureOwnerLogin({ fetch: fetchFn, base, cookie, password: ownerPassword });
    Object.assign(out, { ownerLoginCreated: o.created, ...(o.created ? { ownerPassword, ownerEmail } : {}) });
  }
  return out;
}

/**
 * The limited connector (docs/limited-connector.md): lets an AI app such as Claude connect to PART of the
 * vault, with an ordinary "add a connector" sign-in.
 *
 *   POST /mcp/limited                    the connector's address: passed on to the vault's own MCP endpoint with
 *                                        a key the VAULT limits (connect/key.ts), never with this server's token
 *   GET  /.well-known/oauth-protected-resource/mcp/limited, /.well-known/oauth-authorization-server
 *   POST /auth/limited/register          client registration (RFC 7591), stateless
 *   GET  /auth/limited/authorize         start (PKCE S256), then the owner's consent
 *   GET  /auth/limited/continue          return point after the web login
 *   POST /auth/limited/approve           consent form: owner session + CSRF + the account password
 *   POST /auth/limited/token             code or refresh token → tokens
 *   POST /auth/limited/revoke            RFC 7009
 *   GET  /auth/limited                   the owner's list of connections; POST /auth/limited/end ends one
 *
 * Off (every route 404) until LIMITED_CONNECTOR_KEY_FILE names a key file.
 *
 * Why pass requests on instead of limiting Prism's own tools: one place decides what is visible, the vault, and
 * it is the place the key's leak test tests. Prism adds no data of its own to the answers.
 */
import { createHmac } from "node:crypto";
import { Hono, type Context, type MiddlewareHandler } from "hono";
import { bodyLimit } from "hono/body-limit";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";
import { config } from "../config";
import { getUser } from "../db";
import { bearerFromHeader, isValidChallenge, isValidVerifier, s256, safeEqual, withParams } from "../auth/device";
import { allowedOrigin, cookieSecure } from "../auth/origin";
import { checkPassword } from "../auth/password";
import { CHANGE_PASSWORD_FAILURES, CHANGE_PASSWORD_WINDOW_MS, changePasswordKeys } from "../auth/password-budget";
import { readSession } from "../auth/session";
import { consumeRateLimit, rateLimit, rateLimitClientKey, rateLimited } from "../middleware/ratelimit";
import { readLimitedKey } from "../connect/key";
import * as store from "../connect/store";

export const LIMITED_PATH = "/mcp/limited";
export const LIMITED_CONTINUE_PATH = "/auth/limited/continue";
const REQ_COOKIE = "prism_limited_req";
const SCOPE = "notes";
/** Claude on the web, the Mac app and phones all return here (claude.com/docs/connectors/building/authentication). */
const DEFAULT_REDIRECTS = ["https://claude.ai/api/mcp/auth_callback"];
const MAX_BODY = 8 * 1024 * 1024;
const VAULT_TIMEOUT_MS = 120_000;
const WINDOW_MS = 10 * 60_000;

const enabled = () => !!config.limitedConnectorKeyFile;
const resource = () => `${config.appOrigin}${LIMITED_PATH}`;
const metadataUrl = () => `${config.appOrigin}/.well-known/oauth-protected-resource${LIMITED_PATH}`;

// ---------------------------------------------------------------- where an app may return to

/** An app on the owner's own computer (RFC 8252 §7.3; Claude Code uses `localhost`): any port, path /callback. */
function loopback(uri: string): boolean {
  return /^http:\/\/(localhost|127\.0\.0\.1)(:\d{1,5})?\/callback$/.test(uri) && URL.canParse(uri);
}
export function redirectAllowed(uri: unknown): uri is string {
  return typeof uri === "string" && uri.length <= 512 && (DEFAULT_REDIRECTS.includes(uri) || config.limitedConnectorRedirectUris.includes(uri) || loopback(uri));
}
/** Registered and presented address agree; on the owner's own computer the port may differ. */
function sameRedirect(registered: string, presented: string): boolean {
  if (registered === presented) return true;
  const noPort = (u: string) => u.replace(/^(http:\/\/[^/:]+):\d+/, "$1");
  return loopback(registered) && loopback(presented) && noPort(registered) === noPort(presented);
}

// ---------------------------------------------------------------- clients (nothing is stored)

/** Registration is open to anyone, so it stores nothing: the id itself carries what was registered, signed. */
const clientMac = (body: string) => {
  if (!config.sessionSecret) throw new Error("SESSION_SECRET is not set");
  return createHmac("sha256", config.sessionSecret).update(`limited-client:${body}`).digest("base64url");
};
function clientIdFor(name: string, redirects: string[]): string {
  const body = Buffer.from(JSON.stringify({ n: name, r: redirects })).toString("base64url");
  return `plc_${body}.${clientMac(body)}`;
}
function readClient(id: unknown): { id: string; name: string; redirects: string[] } | null {
  if (typeof id !== "string" || id.length > 4096) return null;
  const m = /^plc_([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]+)$/.exec(id);
  if (!m || !safeEqual(m[2]!, clientMac(m[1]!))) return null;
  const { n, r } = JSON.parse(Buffer.from(m[1]!, "base64url").toString("utf8")) as { n: string; r: string[] };
  return { id, name: n, redirects: r };
}

// ---------------------------------------------------------------- small helpers

const esc = (s: string) => s.replace(/[&<>"']/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[ch]!);

function page(c: Context, status: 200 | 400 | 401 | 403 | 503, title: string, body: string) {
  c.header("Cache-Control", "no-store");
  // Not no-referrer: with it a browser posts the form with `Origin: null`, which the write guard refuses.
  c.header("Referrer-Policy", "same-origin");
  // No form-action: browsers apply it to the redirect after the form, which goes to the app.
  c.header("Content-Security-Policy", "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'");
  return c.html(
    `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${esc(title)}</title><style>
:root{color-scheme:light dark}body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;font:15px/1.5 system-ui,-apple-system,sans-serif;background:light-dark(#f5f5f7,#0f1115);color:light-dark(#1c1c1e,#e8e8ea);padding:16px;box-sizing:border-box}
main{max-width:440px;width:100%;box-sizing:border-box;background:light-dark(#fff,#1a1d23);border:1px solid light-dark(#ddd,#2a2d35);border-radius:14px;padding:28px}
h1{font-size:20px;line-height:1.3;margin:0 0 10px}p{margin:8px 0}.muted{color:light-dark(#666,#9a9aa2);font-size:13px}.problem{color:light-dark(#b3261e,#ff8078)}
label{display:block;font-size:13px;font-weight:600;margin:18px 0 6px}input[type=password]{width:100%;box-sizing:border-box;min-height:44px;padding:10px 12px;border-radius:8px;font-size:16px;border:1px solid #8a8a92;background:transparent;color:inherit}
.row{display:flex;gap:10px;margin-top:20px}button{min-height:44px;padding:10px 14px;border-radius:8px;font:600 14px system-ui,-apple-system,sans-serif;cursor:pointer;border:1px solid light-dark(#b8b8c0,#4a4d55);background:transparent;color:inherit}
.row button{flex:1}button.primary{background:#2a62c4;border-color:#2a62c4;color:#fff}:focus-visible{outline:2px solid #5b8def;outline-offset:2px}
.default{position:absolute;left:-9999px;width:1px;height:1px}code{word-break:break-all}ul{list-style:none;padding:0;margin:16px 0 0}li{display:flex;gap:12px;align-items:center;justify-content:space-between;padding:12px 0;border-top:1px solid light-dark(#ddd,#2a2d35)}
</style></head><body><main>${body}</main></body></html>`,
    status,
  );
}
const problemPage = (c: Context, status: 400 | 401 | 403 | 503, text: string) =>
  page(c, status, "Connect an app", `<h1>This app can't connect</h1><p>${esc(text)}</p><p class="muted">Close this window and start again from the app.</p>`);

const oauthError = (c: Context, status: 400 | 401, error: string, description?: string) => {
  c.header("Cache-Control", "no-store");
  return c.json({ error, ...(description ? { error_description: description } : {}) }, status);
};

const sessionId = (c: Context) => getCookie(c, "prism_session") ?? null;
const csrfFor = (what: string, sid: string) => createHmac("sha256", config.sessionSecret).update(`limited:${what}:${sid}`).digest("base64url");
const clearReqCookie = (c: Context) => deleteCookie(c, REQ_COOKIE, { path: "/auth" });

/** The request parked for THIS browser. The web login returns here when there is one (routes/device.ts). */
export function pendingLimitedRequest(c: Context): store.ParkedRequest | null {
  if (!enabled()) return null;
  const id = getCookie(c, REQ_COOKIE);
  return id ? store.getRequest(id) : null;
}
/** A newer native sign-in in this browser replaces a parked connector request. */
export const forgetLimitedRequest = clearReqCookie;

async function form(c: Context): Promise<Record<string, string>> {
  try {
    const f = await c.req.parseBody();
    return Object.fromEntries(Object.entries(f).filter(([, v]) => typeof v === "string")) as Record<string, string>;
  } catch {
    return {};
  }
}

// ---------------------------------------------------------------- sign-in

export const limitedAuth = new Hono();
limitedAuth.use("*", async (c, next) => (enabled() ? next() : c.json({ error: "not_found" }, 404)));

limitedAuth.post("/register", async (c) => {
  const j = (await c.req.json().catch(() => null)) as Record<string, unknown> | null;
  const redirects = j?.redirect_uris;
  if (!Array.isArray(redirects) || redirects.length === 0 || redirects.length > 5 || !redirects.every(redirectAllowed)) {
    return oauthError(c, 400, "invalid_redirect_uri", "this server does not send sign-ins to that address");
  }
  const given = typeof j?.client_name === "string" ? j.client_name.replace(/[\p{C}\p{Z}]+/gu, " ").trim() : "";
  const name = [...given].slice(0, 60).join("") || "An app";
  c.header("Cache-Control", "no-store");
  return c.json(
    {
      client_id: clientIdFor(name, redirects as string[]),
      client_id_issued_at: Math.floor(Date.now() / 1000),
      client_name: name,
      redirect_uris: redirects,
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
      scope: SCOPE,
    },
    201,
  );
});

function consent(c: Context, req: store.ParkedRequest, sid: string, problem?: string) {
  const key = readLimitedKey();
  if (!key.ok) {
    console.warn(`[limited-connector] not usable: ${key.why}`);
    return problemPage(c, 503, "This server's limited access is not set up correctly. Its log says why.");
  }
  const u = new URL(req.redirect_uri);
  const where = u.protocol === "http:" ? "an app on the computer this browser runs on" : u.host;
  return page(
    c,
    problem ? 403 : 200,
    "Connect an app",
    `<h1>Let this app use ${esc(config.limitedConnectorLabel)}?</h1>` +
      `<p>An app calling itself “${esc(req.client_name)}” wants to connect. The sign-in goes to <strong>${esc(where)}</strong>.</p>` +
      `<p>It will be able to ${key.canWrite ? "read, change and delete" : "read"} ${esc(config.limitedConnectorLabel)}, and nothing else in your vault.</p>` +
      `<p class="muted">Approve only if you just added this connector yourself. You can end it any time at ${esc(config.appOrigin)}/auth/limited.</p>` +
      `<form method="post" action="/auth/limited/approve"><input type="hidden" name="req" value="${esc(req.id)}"><input type="hidden" name="csrf" value="${csrfFor(`approve:${req.id}`, sid)}">` +
      `<input class="default" type="text" name="username" autocomplete="username" value="${esc(config.ownerEmail)}" readonly tabindex="-1" aria-hidden="true">` +
      `<label for="password">Your Prism password</label><input id="password" name="password" type="password" autocomplete="current-password"${problem ? ` aria-invalid="true" aria-describedby="problem"` : ""}>` +
      (problem ? `<p id="problem" class="problem" role="alert">${esc(problem)}</p>` : "") +
      // Return in the password field presses the first submit button: make that Connect.
      `<button class="default" type="submit" name="decision" value="approve" tabindex="-1" aria-hidden="true"></button>` +
      `<div class="row"><button type="submit" name="decision" value="deny">Cancel</button><button class="primary" type="submit" name="decision" value="approve">Connect</button></div></form>`,
  );
}

/** The consent page for the owner; the login for a signed-out browser; a refusal for anyone else. */
function consentOrLogin(c: Context, req: store.ParkedRequest, sid = sessionId(c)) {
  const s = readSession(c);
  // The login honours one fixed `next`; routes/device.ts sends the browser on to LIMITED_CONTINUE_PATH.
  if (!s || !sid) return c.redirect(`/?next=${encodeURIComponent("/auth/device/continue")}`);
  if (s.email !== config.ownerEmail) return problemPage(c, 403, "Only the owner of this Prism server can connect an app this way.");
  return consent(c, req, sid);
}

limitedAuth.get("/authorize", (c) => {
  const q = c.req.query();
  // The app and its address first: nothing is ever sent to an address that was not registered, not even an error.
  const client = readClient(q.client_id);
  if (!client) return problemPage(c, 400, "This server does not know the app. Remove the connector in the app and add it again.");
  if (!redirectAllowed(q.redirect_uri) || !client.redirects.some((r) => sameRedirect(r, q.redirect_uri!))) {
    return problemPage(c, 400, "The app asked to return to an address it did not register.");
  }
  if (q.response_type !== "code") return problemPage(c, 400, "The app asked for a kind of sign-in this server does not offer.");
  if (q.code_challenge_method !== "S256" || !isValidChallenge(q.code_challenge)) return problemPage(c, 400, "The app's request is not protected the way this server requires (PKCE S256).");
  if (q.state !== undefined && q.state.length > 2048) return problemPage(c, 400, "The app's request is too long.");
  if (q.resource !== undefined && q.resource !== resource()) return problemPage(c, 400, `The app asked for a different address. The connector's address is ${resource()}`);
  const req = store.parkRequest({ client_id: client.id, client_name: client.name, redirect_uri: q.redirect_uri, code_challenge: q.code_challenge, state: q.state ?? null });
  setCookie(c, REQ_COOKIE, req.id, { httpOnly: true, secure: cookieSecure(c), sameSite: "Lax", path: "/auth", maxAge: store.REQUEST_TTL_MS / 1000 });
  deleteCookie(c, "prism_device_req", { path: "/auth" }); // one sign-in at a time in a browser: the newest
  return consentOrLogin(c, req);
});

limitedAuth.get("/continue", (c) => {
  const req = pendingLimitedRequest(c);
  return req ? consentOrLogin(c, req) : problemPage(c, 400, "This request expired or was already answered.");
});

limitedAuth.post("/approve", async (c) => {
  const s = readSession(c);
  const sid = sessionId(c);
  if (!s || !sid) return problemPage(c, 401, "You're not signed in.");
  if (s.email !== config.ownerEmail) return problemPage(c, 403, "Only the owner of this Prism server can connect an app this way.");
  const f = await form(c);
  const parked = getCookie(c, REQ_COOKIE);
  if (!f.req || !parked || !safeEqual(f.req, parked)) return problemPage(c, 403, "This request doesn't belong to this browser.");
  if (!f.csrf || !safeEqual(f.csrf, csrfFor(`approve:${f.req}`, sid))) return problemPage(c, 403, "Invalid form token.");
  const req = store.getRequest(f.req);
  if (!req) return problemPage(c, 400, "This request expired or was already answered.");
  const back = (params: Record<string, string>) => {
    clearReqCookie(c);
    c.header("Cache-Control", "no-store");
    c.header("Referrer-Policy", "no-referrer");
    return c.redirect(withParams(req.redirect_uri, { ...params, state: req.state, iss: config.appOrigin }));
  };
  if (f.decision !== "approve") {
    store.takeRequest(req.id);
    return back({ error: "access_denied" });
  }
  // A lifted session must not be able to turn itself into a lasting connection: the password, every time.
  const hash = getUser(s.email)?.password_hash;
  if (!hash) return problemPage(c, 403, "Your account has no password yet. Set one in Prism under Settings → Account, then add the connector again.");
  const keys = changePasswordKeys(s.email, rateLimitClientKey(c));
  if ((rateLimited(keys.account, CHANGE_PASSWORD_FAILURES.account) ?? 0) > 0 || (rateLimited(keys.client, CHANGE_PASSWORD_FAILURES.client) ?? 0) > 0) {
    return consent(c, req, sid, "Too many wrong passwords. Wait 10 minutes, then try again.");
  }
  if (!f.password) return consent(c, req, sid, "Type your password to connect.");
  if (!(await checkPassword(f.password, hash))) {
    consumeRateLimit(keys.account, CHANGE_PASSWORD_FAILURES.account, CHANGE_PASSWORD_WINDOW_MS);
    consumeRateLimit(keys.client, CHANGE_PASSWORD_FAILURES.client, CHANGE_PASSWORD_WINDOW_MS);
    return consent(c, req, sid, "That password is not right.");
  }
  if (!readLimitedKey().ok) return consent(c, req, sid);
  // The password check took a moment: one approval, one code.
  if (!store.takeRequest(req.id)) return problemPage(c, 400, "This request expired or was already answered.");
  return back({ code: store.mintCode(req, s.email) });
});

limitedAuth.post("/token", async (c) => {
  const f = await form(c);
  const client = readClient(f.client_id);
  if (!client) return oauthError(c, 401, "invalid_client");
  if (f.resource !== undefined && f.resource !== resource()) return oauthError(c, 400, "invalid_target");
  let issued: store.Issued | null;
  if (f.grant_type === "authorization_code") {
    if (!f.code || !f.redirect_uri || !isValidVerifier(f.code_verifier)) return oauthError(c, 400, "invalid_request");
    const { redirect_uri, code_verifier } = f as { redirect_uri: string; code_verifier: string };
    issued = store.redeemCode(f.code, (r) => r.client_id === client.id && r.redirect_uri === redirect_uri && safeEqual(s256(code_verifier), r.code_challenge));
  } else if (f.grant_type === "refresh_token") {
    if (!f.refresh_token) return oauthError(c, 400, "invalid_request");
    issued = store.refresh(f.refresh_token, client.id);
  } else return oauthError(c, 400, "unsupported_grant_type");
  if (!issued) return oauthError(c, 400, "invalid_grant");
  c.header("Cache-Control", "no-store");
  c.header("Pragma", "no-cache");
  return c.json({ access_token: issued.accessToken, token_type: "Bearer", expires_in: issued.expiresIn, refresh_token: issued.refreshToken, scope: SCOPE });
});

limitedAuth.post("/revoke", async (c) => {
  const f = await form(c);
  if (f.token) store.endByToken(f.token);
  return c.body(null, 200); // the same answer whether or not it existed
});

limitedAuth.get("/", (c) => {
  const s = readSession(c);
  const sid = sessionId(c);
  if (!s || !sid) return problemPage(c, 401, "Sign in to Prism in this browser first, then open this page again.");
  if (s.email !== config.ownerEmail) return problemPage(c, 403, "Only the owner of this Prism server can see this.");
  const day = (t: number) => new Date(t).toISOString().slice(0, 10);
  const key = readLimitedKey();
  const rows = store.listConnections().map((r) => {
    const u = new URL(r.redirect_uri);
    return (
      `<li><span><strong>${esc(r.client_name)}</strong><br><span class="muted">${esc(u.protocol === "http:" ? "app on a computer" : u.host)} · since ${day(r.created_at)} · ` +
      `${r.last_used_at ? `last used ${day(r.last_used_at)}` : "never used"}</span></span>` +
      `<form method="post" action="/auth/limited/end"><input type="hidden" name="id" value="${esc(r.id)}"><input type="hidden" name="csrf" value="${csrfFor("end", sid)}">` +
      `<button type="submit" aria-label="End ${esc(r.client_name)}">End</button></form></li>`
    );
  });
  return page(
    c,
    200,
    "Connected apps",
    `<h1>Apps with limited access</h1><p>They can use ${esc(config.limitedConnectorLabel)}, and nothing else in your vault. The address to add in an app:</p><p><code>${esc(resource())}</code></p>` +
      (key.ok ? "" : `<p class="problem" role="alert">Not working now: ${esc(key.why)}.</p>`) +
      (rows.length ? `<ul>${rows.join("")}</ul>` : `<p class="muted">No app is connected.</p>`),
  );
});

limitedAuth.post("/end", async (c) => {
  const s = readSession(c);
  const sid = sessionId(c);
  const f = await form(c);
  if (!s || !sid || s.email !== config.ownerEmail) return problemPage(c, 403, "Only the owner of this Prism server can do this.");
  if (!f.csrf || !safeEqual(f.csrf, csrfFor("end", sid))) return problemPage(c, 403, "Invalid form token.");
  if (f.id) store.endConnection(f.id);
  return c.redirect("/auth/limited", 303);
});

// ---------------------------------------------------------------- the connector itself

function challenge(c: Context, invalid: boolean) {
  c.header("WWW-Authenticate", `Bearer resource_metadata="${metadataUrl()}", scope="${SCOPE}"${invalid ? `, error="invalid_token"` : ""}`);
  c.header("Cache-Control", "no-store");
  return c.json({ error: invalid ? "invalid_token" : "unauthorized" }, 401);
}
const FORWARD = ["content-type", "accept", "mcp-protocol-version", "mcp-session-id", "mcp-method", "mcp-name"];
const ANSWER = ["content-type", "mcp-protocol-version", "mcp-session-id"];

/** Who is asking, before a byte of the body is read. */
const admit: MiddlewareHandler<{ Variables: { limitedKey: string } }> = async (c, next) => {
  const origin = c.req.header("origin");
  if (origin && !allowedOrigin(c, origin)) return c.json({ error: "forbidden_origin" }, 403);
  const failKey = `limited-authfail:${rateLimitClientKey(c)}`;
  const tooMany = (retry: number) => (c.header("Retry-After", String(retry)), c.json({ error: "rate_limited", retryAfter: retry }, 429));
  const bearer = bearerFromHeader(c.req.header("authorization"));
  const connection = bearer?.startsWith(store.ACCESS_PREFIX) ? store.verifyAccess(bearer) : null;
  if (!connection || connection.email !== config.ownerEmail) {
    // After the token, not before: a hosted app shares its address with strangers, who must not lock it out.
    const blocked = rateLimited(failKey, config.mcpAuthFailuresPer10Min);
    if (blocked !== null) return tooMany(blocked);
    // An expired token is how every hour ends for an honest app: only a missing or foreign one counts as a guess.
    if (bearer && !bearer.startsWith(store.ACCESS_PREFIX)) consumeRateLimit(failKey, config.mcpAuthFailuresPer10Min, WINDOW_MS);
    return challenge(c, !!bearer);
  }
  const retry = consumeRateLimit(`limited:${connection.id}`, config.mcpRatePerMinute, 60_000);
  if (retry !== null) return tooMany(retry);

  const key = readLimitedKey();
  if (!key.ok) {
    console.warn(`[limited-connector] not usable: ${key.why}`);
    return c.json({ error: "unavailable", error_description: "this server's limited access is not set up correctly" }, 503);
  }
  c.set("limitedKey", key.token);
  return next();
};

async function passOn(c: Context<{ Variables: { limitedKey: string } }>): Promise<Response> {
  const headers = new Headers({ authorization: `Bearer ${c.get("limitedKey")}` });
  for (const h of FORWARD) {
    const v = c.req.header(h);
    if (v !== undefined) headers.set(h, v);
  }
  let res: Response;
  try {
    res = await fetch(`${config.parachuteUrl}/vault/${encodeURIComponent(config.parachuteVault)}/mcp`, {
      method: "POST",
      headers,
      body: await c.req.arrayBuffer(),
      redirect: "error", // the key goes to the vault and nowhere else
      signal: AbortSignal.any([AbortSignal.timeout(VAULT_TIMEOUT_MS), c.req.raw.signal]),
    });
  } catch (e) {
    console.warn(`[limited-connector] the vault did not answer (${(e as Error).name})`);
    return c.json({ error: "upstream_error" }, 502);
  }
  if (res.status === 401 || res.status === 403) {
    // The KEY was refused, not the app: a 401 here would send the app round the sign-in for nothing.
    await res.body?.cancel();
    console.warn(`[limited-connector] the vault refused the key (${res.status})`);
    return c.json({ error: "unavailable", error_description: "the vault refused this server's limited key" }, 503);
  }
  const out = new Headers({ "cache-control": "no-store", "x-accel-buffering": "no" });
  for (const h of ANSWER) {
    const v = res.headers.get(h);
    if (v !== null) out.set(h, v);
  }
  return new Response(res.body, { status: res.status, headers: out });
}

export function mountLimitedConnector(app: Hono): void {
  const off: MiddlewareHandler = async (c, next) => (enabled() ? next() : c.json({ error: "not_found" }, 404));
  const open = (c: Context, doc: Record<string, unknown>) => {
    c.header("Cache-Control", "public, max-age=3600");
    c.header("Access-Control-Allow-Origin", "*"); // discovery documents carry no secret
    return c.json(doc);
  };
  app.get(`/.well-known/oauth-protected-resource${LIMITED_PATH}`, off, (c) =>
    open(c, {
      resource: resource(),
      resource_name: `Prism: ${config.limitedConnectorLabel}`,
      authorization_servers: [config.appOrigin],
      scopes_supported: [SCOPE],
      bearer_methods_supported: ["header"],
    }),
  );
  const at = (p: string) => `${config.appOrigin}/auth/limited/${p}`;
  app.get("/.well-known/oauth-authorization-server", off, (c) =>
    open(c, {
      issuer: config.appOrigin,
      authorization_endpoint: at("authorize"),
      token_endpoint: at("token"),
      registration_endpoint: at("register"),
      revocation_endpoint: at("revoke"),
      scopes_supported: [SCOPE],
      response_types_supported: ["code"],
      grant_types_supported: ["authorization_code", "refresh_token"],
      code_challenge_methods_supported: ["S256"],
      token_endpoint_auth_methods_supported: ["none"],
      revocation_endpoint_auth_methods_supported: ["none"],
      authorization_response_iss_parameter_supported: true,
    }),
  );
  const tooLarge = (c: Context) => c.json({ error: "too_large" }, 413);
  for (const p of ["register", "approve", "token", "revoke", "end"]) app.use(`/auth/limited/${p}`, bodyLimit({ maxSize: 16 * 1024, onError: tooLarge }));
  app.use("/auth/limited/register", rateLimit({ max: 30, windowMs: WINDOW_MS, name: "limited-register" }));
  app.use("/auth/limited/authorize", rateLimit({ max: 30, windowMs: WINDOW_MS, name: "limited-authorize" }));
  app.use("/auth/limited/token", rateLimit({ max: 120, windowMs: WINDOW_MS, name: "limited-token" }));
  app.route("/auth/limited", limitedAuth);

  app.post(LIMITED_PATH, off, admit, bodyLimit({ maxSize: MAX_BODY, onError: tooLarge }), passOn);
  // No standing stream and no session to delete: the spec's answer for a server without them.
  app.on(["GET", "DELETE"], LIMITED_PATH, off, (c) => (c.header("Allow", "POST"), c.json({ error: "method_not_allowed" }, 405)));
}

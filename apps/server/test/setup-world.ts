/**
 * A made-up Mac for `prism setup`, for host-setup-golden / host-setup-guided (and the program the
 * latter runs in a real terminal, setup-tty-driver.ts): a scratch home and bundle, FAKE `bun`,
 * `parachute` and `parachute-vault` shell scripts, an injected launchctl that only remembers, and
 * a fetch that answers for the hub (:1939), the vault (:1940) and the server (:9613) from memory.
 * Nothing here opens a socket, so a real Parachute on this machine is never asked anything.
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";

import type { Ctx } from "../../../packaging/host/cli/commands";
import type { SetupDeps } from "../../../packaging/host/cli/setup";
import type { Fetch } from "../../../packaging/host/cli/health";
import type { Runner } from "../../../packaging/host/cli/launchd";
import { loadIdentity } from "../../../packaging/host/cli/plist";
import { layoutFor, privateDirs, type Layout } from "../../../packaging/host/cli/paths";
import { emptyState, writeState } from "../../../packaging/host/cli/state";
import { freshEnv, setKeys } from "../../../packaging/host/cli/hostenv";

const REPO = resolve(import.meta.dirname, "../../..");
const LAUNCHD_DIR = join(REPO, "packaging/host/launchd");
const LABELS = loadIdentity(LAUNCHD_DIR).labelPrefix;
export const NOW = new Date("2026-10-20T00:00:00Z");
export const PORT = 9613;
export const EMAIL = "ana@example.com";

const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString("base64url");
export const token = (jti: string, scope: string) =>
  `${b64({ alg: "EdDSA", typ: "JWT" })}.${b64({ jti, scope, iss: "http://127.0.0.1:1939", exp: Math.floor(NOW.getTime() / 1000) + 365 * 86400 })}.c2lnbmF0dXJlc2ln`;
export const WRITE_TOKEN = token("jti-write", "vault:default:write");
export const ADMIN_TOKEN = token("jti-admin", "vault:default:admin");

/** `parachute`: mints the prepared tokens; `auth set-password` asks twice, as the real one does. */
export const FAKE_HUB = `#!/bin/sh
printf 'hub %s\\n' "$*" >> "$HOME/calls"
case "$*" in
  "auth set-password")
    stty -echo; printf 'New password: '; IFS= read -r a; echo; printf 'Confirm password: '; IFS= read -r b; echo; stty echo
    [ "$a" = "$b" ] || { echo "The passwords do not match."; exit 1; }
    printf 'Create admin "owner"? [y/N] '; IFS= read -r c
    [ "$c" = y ] || exit 1
    echo t > "$PARACHUTE_HOME/operator.token"; echo "Admin created." ;;
  *vault:default:admin*) echo '${ADMIN_TOKEN}' ;;
  "auth mint-token"*) echo '${WRITE_TOKEN}' ;;
  "auth revoke-token"*) echo ok ;;
  *) exit 2 ;;
esac
`;
export const FAKE_VAULT = `#!/bin/sh
printf 'vault %s\\n' "$*" >> "$HOME/calls"
if [ "$1" = create ]; then mkdir -p "$PARACHUTE_HOME/vault/data/$2"; : > "$PARACHUTE_HOME/vault/data/$2/vault.yaml"; echo '{"name":"'"$2"'"}'; exit 0; fi
exit 2
`;

export type Item = { id: string; group: string; done: boolean; detail?: string };
export const CHECKLIST: Item[] = [
  { id: "vault", group: "core", done: true },
  { id: "server", group: "core", done: true },
  { id: "owner", group: "core", done: false },
  { id: "secrets", group: "core", done: true },
  { id: "device", group: "devices", done: false, detail: "No app has signed in to this server yet." },
  { id: "reachable", group: "devices", done: false, detail: "This server answers on this computer only." },
  { id: "integration:github", group: "optional", done: false },
  { id: "comms", group: "comms", done: false, detail: "Comms is off on this server." },
  { id: "minutes", group: "optional", done: false },
];

export interface World {
  root: string;
  home: string;
  layout: Layout;
  bundle: string;
  /** launchd jobs that are loaded (labels). */
  loaded: Set<string>;
  /** Something answers on :1939 / :1940 that Prism did not start. */
  hubUp: boolean;
  vaultUp: boolean;
  serverUp: boolean;
  checklist: Item[];
  opened: string[];
  macos: string;
  fetches: string[];
}

export interface WorldOptions {
  installed?: boolean;
  launchd?: boolean;
  parachute?: boolean;
  /** Parachute's vault, admin and Prism's stock mode are all there, and the hub runs. */
  ready?: boolean;
  token?: boolean;
  theirUnit?: boolean;
}

function writeBundle(dir: string) {
  for (const d of ["bin", "share"]) mkdirSync(join(dir, d), { recursive: true });
  writeFileSync(join(dir, "bin", "prism"), "#!/bin/sh\n", { mode: 0o755 });
  writeFileSync(
    join(dir, "build-info.json"),
    JSON.stringify({ name: "prism-host", version: "0.9.7", platform: "darwin", arch: "arm64", commit: "x", builtAt: "2026-10-20", node: { version: "22.0.0", sha256: "x" }, parachute: { bundled: false, version: null }, paths: { node: "runtime/node/bin/node", cli: "libexec/prism.mjs", server: "x", tsxLoader: "x", web: "x", webNative: "x", launchd: "share/launchd" } }),
  );
  symlinkSync(LAUNCHD_DIR, join(dir, "share", "launchd"));
}

export function installParachute(home: string) {
  mkdirSync(join(home, ".bun", "bin"), { recursive: true });
  writeFileSync(join(home, ".bun", "bin", "parachute"), FAKE_HUB, { mode: 0o755 });
  writeFileSync(join(home, ".bun", "bin", "parachute-vault"), FAKE_VAULT, { mode: 0o755 });
}

export function world(o: WorldOptions = {}, root = mkdtempSync(join(tmpdir(), "prism-guided-test-"))): World {
  const home = join(root, "home");
  mkdirSync(join(home, "Library", "LaunchAgents"), { recursive: true });
  const layout = layoutFor(join(root, "Host"));
  const bundle = join(root, "Prism", "prism-host-0.9.7-darwin-arm64");
  writeBundle(bundle);
  const w: World = { root, home, layout, bundle, loaded: new Set(), hubUp: false, vaultUp: false, serverUp: false, checklist: structuredClone(CHECKLIST), opened: [], macos: "15.1", fetches: [] };
  if (o.parachute || o.ready) installParachute(home);
  if (o.installed || o.ready) {
    for (const d of privateDirs(layout)) mkdirSync(d, { recursive: true, mode: 0o700 });
    const s = emptyState(NOW.toISOString(), o.launchd ?? true, o.ready ? "stock" : "external");
    s.current = "0.9.7";
    s.installed = ["0.9.7"];
    writeState(layout, s);
    writeBundle(join(layout.appRoot, "0.9.7"));
    symlinkSync("0.9.7", layout.current);
    mkdirSync(join(layout.prefix, "bin"), { recursive: true });
    writeFileSync(join(layout.prefix, "bin", "prism"), "#!/bin/sh\n", { mode: 0o755 });
    let env = freshEnv(layout, { ownerEmail: EMAIL, port: PORT });
    if (o.ready) {
      const p = layout.parachuteHome;
      mkdirSync(join(p, "vault", "data", "default"), { recursive: true, mode: 0o700 });
      writeFileSync(join(p, "vault", "data", "default", "vault.yaml"), "");
      writeFileSync(join(p, "operator.token"), "t\n", { mode: 0o600 });
      env = setKeys(env, [["PARACHUTE_BIN", join(home, ".bun/bin/parachute")], ["PARACHUTE_VAULT_BIN", join(home, ".bun/bin/parachute-vault")], ["PARACHUTE_HOME", p]]);
      w.loaded.add(`${LABELS}.hub`);
    }
    if (o.token) env = setKeys(env, [["PARACHUTE_TOKEN", WRITE_TOKEN]]);
    writeFileSync(layout.envFile, env, { mode: 0o600 });
    hostKey(w);
  }
  if (o.theirUnit) {
    writeFileSync(join(home, "Library", "LaunchAgents", "computer.parachute.hub.plist"), "<plist/>");
  }
  return w;
}

/** The running server writes its host key; here that is when it first answers. */
function hostKey(w: World) {
  writeFileSync(join(w.layout.data, "host-signin.key"), "setup-test-host-key-0123456789abcdefghijkl\n", { mode: 0o600 });
}

export function fakeFetch(w: World): Fetch {
  return async (url, init) => {
    w.fetches.push(url);
    const json = (status: number, body: unknown) => ({ status, ok: status < 300, json: async () => body, text: async () => JSON.stringify(body) });
    const prisms = w.loaded.has(`${LABELS}.hub`);
    const auth = (init?.headers as Record<string, string> | undefined) ?? {};
    const bearer = (auth.authorization ?? auth.Authorization ?? "").replace(/^Bearer /, "");
    if (url.startsWith("http://127.0.0.1:1939/") && (w.hubUp || prisms)) return json(200, {});
    if (url.startsWith("http://127.0.0.1:1940/") && (w.vaultUp || prisms)) {
      if (url.endsWith("/health")) return json(200, { ok: true });
      if (![WRITE_TOKEN, ADMIN_TOKEN].includes(bearer)) return json(401, { error: "unauthorized" });
      if (url.includes("/api/types")) return json(404, {});
      return json(200, []);
    }
    if (url.startsWith(`http://127.0.0.1:${PORT}/`) && (w.serverUp || w.loaded.has(`${LABELS}.server`))) {
      if (!existsSync(join(w.layout.data, "host-signin.key"))) hostKey(w);
      if (url.includes("/health")) return json(200, { ok: true });
      if (url.endsWith("/api/version")) return json(200, { version: "0.9.7" });
      if (url.endsWith("/auth/local/setup")) return json(200, { ready: true, steps: w.checklist, ecosystem: [{ app: "prism", ready: w.checklist.find((s) => s.id === "owner")!.done }] });
      if (url.endsWith("/auth/local/link")) return json(201, { url: `http://localhost:${PORT}/auth/local/signin?token=${"t".repeat(43)}`, expiresAt: "2026-10-20T00:10:00.000Z", expiresInSeconds: 600, email: EMAIL, appOrigin: `http://localhost:${PORT}`, appOriginIsLocal: true });
    }
    throw new Error(`ECONNREFUSED ${url}`);
  };
}

export function ctxFor(w: World): Ctx {
  const runner: Runner = async (cmd, args) => {
    if (cmd !== "launchctl") return { code: 1, stdout: "", stderr: `not on this made-up Mac: ${cmd}` };
    const [verb, a, b] = args;
    const label = (a ?? "").split("/").pop()!;
    if (verb === "print") return w.loaded.has(label) ? { code: 0, stdout: "state = running\n\tpid = 4242\n", stderr: "" } : { code: 113, stdout: "", stderr: "Could not find service" };
    if (verb === "bootstrap") w.loaded.add(basename(b!, ".plist"));
    if (verb === "bootout") w.loaded.delete(label);
    return { code: 0, stdout: "", stderr: "" };
  };
  return {
    bundleRoot: w.bundle,
    home: w.home,
    uid: 501,
    env: { PATH: "/usr/bin:/bin", HOME: w.home, PRISM_HOME: w.layout.prefix, PRISM_APPLICATIONS_DIRS: join(w.root, "Applications"), PRISM_TAILSCALE_BIN: join(w.root, "no-tailscale") },
    runner,
    fetch: fakeFetch(w),
    probes: { hardwareArch: () => "arm64", platform: () => "darwin", macosVersion: () => w.macos, portFree: async () => true, freeBytes: () => 50 * 1024 ** 3, isRoot: () => false },
    openSqlite: () => {
      throw new Error("unused");
    },
    copyTree: (_src, dst) => writeBundle(dst),
    now: () => NOW,
    log: () => {},
    healthTimeoutMs: 1000,
    openUrl: async (u) => void w.opened.push(u),
  };
}

/** Tag schemas that remember being written. */
export function fakeSeed(): SetupDeps {
  let done = false;
  return {
    loadSchemas: () => ({ task: { description: "A task", fields: {} }, person: { description: "A person", fields: {} } }),
    async seed(o) {
      const todo = done ? [] : ["task", "person"];
      if (!o.dryRun) done = true;
      return { created: todo, updated: [], unchanged: done && !todo.length ? ["task", "person"] : [], skipped: [], details: {}, dryRun: !!o.dryRun };
    },
  };
}

export const calls = (w: World) => (existsSync(join(w.home, "calls")) ? readFileSync(join(w.home, "calls"), "utf8").trim().split("\n") : []);
export const cleanUp = (w: World) => rmSync(w.root, { recursive: true, force: true });

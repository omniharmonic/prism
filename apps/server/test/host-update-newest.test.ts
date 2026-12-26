/**
 * `prism update` without a file (packaging/host/cli/releases.ts, commands.ts): which release it
 * takes, that it goes through the one verified update, and that nothing changes when it cannot.
 * The network is a fake download; the signatures are made here with a throwaway key.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, randomBytes, sign } from "node:crypto";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { cmdUpdate, realUpdateDeps, releaseKeyPath, type Ctx } from "../../../packaging/host/cli/commands";
import { main } from "../../../packaging/host/cli/main";
import { EXIT } from "../../../packaging/host/cli/exit-codes";
import { realRunner } from "../../../packaging/host/cli/launchd";
import { layoutFor, versionDir } from "../../../packaging/host/cli/paths";
import { parseArgs } from "../../../packaging/host/cli/args";
import { emptyState, readState, writeState } from "../../../packaging/host/cli/state";
import { RELEASES_API, curlArgs, newestHost, type Download } from "../../../packaging/host/cli/releases";
import type { UpdateDeps } from "../../../packaging/host/cli/update";

const args = (...a: string[]) => parseArgs(["update", ...a], { bool: ["check", "force", "allow-unsigned", "dry-run"], value: ["prefix", "sums", "sig", "sha256", "timeout", "parachute-home"] });
const rel = (tag_name: string, draft = false, prerelease = false) => ({ tag_name, draft, prerelease });
const LIST = [rel("prism-client-v9.0.0"), rel("prism-host-v0.9.6"), rel("prism-host-v5.0.0", true), rel("prism-host-v4.0.0", false, true), rel("prism-host-v0.10.0"), rel("prism-host-v3.0.0-rc.1")];

const info = (version: string) => ({
  name: "prism-host", version, platform: "darwin", arch: "arm64", commit: "abc", builtAt: "2026-12-26T00:00:00Z",
  node: { version: "22.23.3", sha256: "x" }, parachute: { bundled: false, version: null },
  paths: { node: "runtime/node/bin/node", cli: "libexec/prism.mjs", server: "s", tsxLoader: "t", web: "w", webNative: "n", launchd: "share/launchd" },
});

/** An install of `current` (not under launchd), and a signed 0.10.0 on a fake GitHub. */
function world(current: string) {
  const root = mkdtempSync(join(tmpdir(), "prism-newest-test-"));
  const layout = layoutFor(join(root, "Host"));
  const live = versionDir(layout, current);
  mkdirSync(join(live, "share"), { recursive: true });
  mkdirSync(layout.data, { recursive: true });
  writeFileSync(join(live, "build-info.json"), JSON.stringify(info(current)));
  symlinkSync(current, layout.current);
  writeState(layout, { ...emptyState("2026-12-26T00:00:00Z", false, "none"), current, installed: [current] });

  const pair = generateKeyPairSync("ed25519");
  const id = randomBytes(8);
  writeFileSync(releaseKeyPath(live), `untrusted comment: k\n${Buffer.concat([Buffer.from("Ed"), id, Buffer.from(pair.publicKey.export({ format: "jwk" }).x!, "base64url")]).toString("base64")}\n`);
  const name = "prism-host-0.10.0-darwin-arm64";
  mkdirSync(join(root, "b", name), { recursive: true });
  writeFileSync(join(root, "b", name, "build-info.json"), JSON.stringify(info("0.10.0")));
  assert.equal(spawnSync("tar", ["-czf", join(root, "b.tgz"), "-C", join(root, "b"), name]).status, 0);
  const tar = readFileSync(join(root, "b.tgz"));
  const sums = Buffer.from(`${createHash("sha256").update(tar).digest("hex")}  ${name}.tar.gz\n`);
  const signed = (key = pair.privateKey) => {
    const sig = sign(null, createHash("blake2b512").update(sums).digest(), key);
    const comment = "prism-host 0.10.0 abc";
    return Buffer.from(`untrusted comment: s\n${Buffer.concat([Buffer.from("ED"), id, sig]).toString("base64")}\ntrusted comment: ${comment}\n${sign(null, Buffer.concat([sig, Buffer.from(comment)]), key).toString("base64")}\n`);
  };
  const at = "https://github.com/omniharmonic/prism/releases/download/prism-host-v0.10.0";
  const net = new Map<string, Buffer>([[RELEASES_API, Buffer.from(JSON.stringify(LIST))], [`${at}/SHA256SUMS`, sums], [`${at}/SHA256SUMS.minisig`, signed()], [`${at}/${name}.tar.gz`, tar]]);
  const asked: string[] = [];
  const dirs = new Set<string>();
  const download: Download = async (url, file) => {
    asked.push(url);
    dirs.add(dirname(file));
    const b = net.get(url);
    if (!b) return "curl: (6) Could not resolve host";
    writeFileSync(file, b);
    return null;
  };
  const ctx = { bundleRoot: live, home: root, uid: 501, env: { PRISM_HOME: layout.prefix }, runner: realRunner, fetch: async () => { throw new Error("no server"); }, now: () => new Date(0), log: () => {}, healthTimeoutMs: 1, download, openSqlite: () => { throw new Error("no database here"); } } as unknown as Ctx;
  const unchanged = () => {
    assert.equal(readlinkSync(layout.current), current);
    assert.equal(readState(layout)!.current, current);
    assert.deepEqual(readdirSync(layout.appRoot).sort(), [current, "current"].sort());
  };
  const done = () => {
    for (const d of dirs) assert.equal(existsSync(d), false, "the download folder is gone");
    rmSync(root, { recursive: true, force: true });
  };
  return { ctx, layout, net, at, name, asked, signed, unchanged, done };
}

test("the newest host: by version, never a draft, a pre-release or another app; curl is HTTPS only", () => {
  assert.equal(newestHost(LIST), "0.10.0");
  assert.equal(newestHost([rel("prism-client-v1.0.0"), null]), null);
  assert.equal(newestHost({ message: "rate limited" }), null);
  const a = curlArgs("https://x/y", "/f");
  assert.equal(a[0], "-q", "no ~/.curlrc");
  assert.equal(a[a.indexOf("--proto") + 1], "=https");
});

test("already the newest, or newer than it: says so, exit 0, downloads nothing", async () => {
  for (const [current, says] of [["0.10.0", /0\.10\.0 is the newest version/], ["0.11.0", /newer than the newest published version \(0\.10\.0\)/]] as Array<[string, RegExp]>) {
    const w = world(current);
    for (const a of [args(), args("--check")]) {
      const r = await cmdUpdate(w.ctx, a);
      assert.equal(r.code, EXIT.OK);
      assert.equal(r.status, "unchanged");
      assert.match(String(r.message), says);
    }
    assert.deepEqual([...new Set(w.asked)], [RELEASES_API]);
    w.unchanged();
    w.done();
  }
});

test("--check only looks", async () => {
  const w = world("0.9.6");
  const r = await cmdUpdate(w.ctx, args("--check"));
  assert.deepEqual([r.code, r.status, r.from, r.to], [EXIT.OK, "available", "0.9.6", "0.10.0"]);
  assert.deepEqual(w.asked, [RELEASES_API]);
  w.unchanged();
  await assert.rejects(cmdUpdate(w.ctx, args("/x.tar.gz", "--check")), (e: { code?: number }) => e.code === EXIT.USAGE);
  w.done();
});

test("older: downloads the three files and goes through the verified update; --dry-run changes nothing", async () => {
  const w = world("0.9.6");
  const dry = await cmdUpdate(w.ctx, args("--dry-run"));
  assert.equal(dry.status, "dry_run", String(dry.reason));
  w.unchanged();
  // The real steps, but for the backup (there is no database in this scratch install).
  const deps = { ...realUpdateDeps(w.ctx, w.layout, readState(w.layout)!, args()), backup: async () => ({ ok: true, dir: "/b" }) };
  const r = await cmdUpdate(w.ctx, args(), deps);
  assert.equal(r.status, "swapped_unmanaged", String(r.reason));
  assert.match(String((r.steps as string[])[0]), /verified .*SHA256SUMS signed by key/);
  assert.equal(r.backup, "/b");
  assert.equal(readState(w.layout)!.current, "0.10.0");
  assert.equal(readState(w.layout)!.previous, "0.9.6");
  w.done();
});

test("a new version that does not start: the update's own rollback, said plainly", async () => {
  const w = world("0.9.6");
  let current = "0.9.6";
  const seen: string[] = [];
  const deps: UpdateDeps = {
    log: () => {}, verify: async (t) => (seen.push(basename(t)), { ok: true }), unpack: async () => ({ dir: "/s", info: info("0.10.0") as never }), discard: () => {},
    installed: () => ({ current, previous: null, dataVersion: current }), backup: async () => ({ ok: true, dir: "/b" }), place: () => {}, restorePlaced: () => {},
    pointCurrent: (v) => void (current = v), managed: () => true, restart: async () => {}, waitHealthy: async (v) => (v === "0.9.6" ? { ok: true } : { ok: false, reason: "no answer" }), record: () => {}, prune: () => {},
  };
  const r = await cmdUpdate(w.ctx, args(), deps);
  assert.equal(r.code, EXIT.ROLLED_BACK);
  assert.equal(current, "0.9.6");
  assert.deepEqual(seen, [`${w.name}.tar.gz`]);
  assert.match(String(r.message), /0\.10\.0 did not start properly, so this Mac is back on 0\.9\.6, which is running\.\nWhy: no answer/);
  w.done();
});

test("a signature by another key, no signature, or an old release under a new name: refused, the old version stays", async () => {
  const w = world("0.9.6");
  const sig = `${w.at}/SHA256SUMS.minisig`;
  w.net.set(sig, w.signed(generateKeyPairSync("ed25519").privateKey));
  const r = await cmdUpdate(w.ctx, args());
  assert.equal(r.code, EXIT.VERIFY_FAILED);
  assert.match(String(r.message), /was not updated; this Mac still has 0\.9\.6\.\nWhy: .*does not verify/);
  w.unchanged();
  // Properly signed files of 0.10.0, offered as 0.12.0: the signed sums do not name that file.
  w.net.set(sig, w.signed());
  w.net.set(RELEASES_API, Buffer.from(JSON.stringify([rel("prism-host-v0.12.0")])));
  for (const f of ["SHA256SUMS", "SHA256SUMS.minisig", `${w.name}.tar.gz`]) w.net.set(`${w.at}/${f}`.replaceAll("0.10.0", "0.12.0"), w.net.get(`${w.at}/${f}`)!);
  assert.equal((await cmdUpdate(w.ctx, args())).code, EXIT.VERIFY_FAILED);
  w.unchanged();
  w.done();
});

test("no network, at the lookup or at any file: exit 1, nothing changed", async () => {
  for (const missing of ["releases?", "SHA256SUMS", "SHA256SUMS.minisig", ".tar.gz"]) {
    const w = world("0.9.6");
    for (const k of w.net.keys()) if (missing === "releases?" ? k === RELEASES_API : k.endsWith(missing)) w.net.delete(k);
    await assert.rejects(cmdUpdate(w.ctx, args()), (e: { code?: number; message: string }) => e.code === EXIT.ERROR && /Nothing was changed\. Check the connection/.test(e.message));
    w.unchanged();
    w.done();
  }
});

test("without a file, no flag can loosen the update", async () => {
  const w = world("0.9.6");
  for (const f of [["--force"], ["--allow-unsigned"], ["--sha256", "a".repeat(64)], ["--sums", "/s"], ["--sig", "/s"]]) {
    await assert.rejects(cmdUpdate(w.ctx, args(...f)), (e: { code?: number }) => e.code === EXIT.USAGE);
  }
  assert.deepEqual(w.asked, []);
  assert.equal(await main(["update", "--check", "--json"], w.ctx), EXIT.OK);
  w.unchanged();
  w.done();
});

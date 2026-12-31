/**
 * site/install.sh (https://prism.pub/install.sh) against a local HTTP server: a made-up release,
 * signed with a key made here, in a scratch HOME. The script itself is what runs; only its
 * constants (addresses, the pinned key, PATH) are pointed at the fixture, each replaced exactly
 * once. uname, sw_vers, codesign … are stand-ins on that PATH, so no test depends on this machine.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash, generateKeyPairSync, sign, type KeyObject } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const SCRIPT = readFileSync(resolve(import.meta.dirname, "../../../site/install.sh"), "utf8");
const COMMIT = "a".repeat(40);
const KEY_ID = Buffer.from("0123456789abcdef", "hex");
const root = mkdtempSync(join(tmpdir(), "prism-install-test-"));
const files = new Map<string, Buffer>();
let server: Server;
let base = "";
let releaseKey: KeyObject;
let publicLine = "";
let n = 0;

const exe = (path: string, text: string) => (writeFileSync(path, text), chmodSync(path, 0o755));
const sha256 = (b: Buffer) => createHash("sha256").update(b).digest("hex");

function minisign(message: Buffer, comment: string, key = releaseKey): Buffer {
  const sig = sign(null, createHash("blake2b512").update(message).digest(), key);
  const globalSig = sign(null, Buffer.concat([sig, Buffer.from(comment)]), key);
  return Buffer.from(`untrusted comment: test\n${Buffer.concat([Buffer.from("ED"), KEY_ID, sig]).toString("base64")}\ntrusted comment: ${comment}\n${globalSig.toString("base64")}\n`);
}

/** A release on the fixture server. `withSkills`: the bundle carries the setup skills itself. */
function release(version: string, o: { withSkills?: boolean; knowsFor?: boolean } = {}) {
  const name = `prism-host-${version}-darwin-arm64`;
  const work = mkdtempSync(join(root, "bundle-"));
  const b = join(work, name);
  mkdirSync(join(b, "runtime/node/bin"), { recursive: true });
  mkdirSync(join(b, "bin"));
  exe(join(b, "runtime/node/bin/node"), `#!/bin/sh\nexec "${process.execPath}" "$@"\n`);
  exe(join(b, "bin/prism"), `#!/bin/sh\n[ "$1" != help ] || { echo "setup ${o.knowsFor ? "--for APPS" : ""}"; exit 0; }\n[ -t 0 ] && t=terminal || t=none\necho "FAKE-SETUP stdin=$t $*"\necho "DEVICE $(tty)"\nexit 12\n`);
  writeFileSync(join(b, "build-info.json"), JSON.stringify({ version }));
  if (o.withSkills) {
    mkdirSync(join(b, "share/skills/prism-setup"), { recursive: true });
    writeFileSync(join(b, "share/skills/prism-setup/SKILL.md"), "bundled skill");
  }
  const tgz = join(work, "b.tar.gz");
  assert.equal(spawnSync("tar", ["-czf", tgz, "-C", work, name]).status, 0);
  const tarball = readFileSync(tgz);
  const sums = Buffer.from(`${sha256(tarball)}  ${name}.tar.gz\n`);
  const at = `/download/prism-host-v${version}`;
  files.set(`${at}/${name}.tar.gz`, tarball);
  files.set(`${at}/SHA256SUMS`, sums);
  files.set(`${at}/SHA256SUMS.minisig`, minisign(sums, `prism-host ${version} ${COMMIT}`));
  return { name, at };
}

before(async () => {
  const pair = generateKeyPairSync("ed25519");
  releaseKey = pair.privateKey;
  publicLine = Buffer.concat([Buffer.from("Ed"), KEY_ID, Buffer.from((pair.publicKey.export({ format: "jwk" }) as { x: string }).x, "base64url")]).toString("base64");
  server = createServer((req, res) => {
    const f = files.get(req.url ?? "");
    res.writeHead(f ? 200 : 404);
    res.end(f);
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  release("0.9.6");
  release("0.10.0", { withSkills: true, knowsFor: true });
  const rel = (tag_name: string, draft = false, prerelease = false) => ({ tag_name, draft, prerelease, body: '"tag_name": "prism-host-v7.7.7"', name: null });
  // Not in version order; a draft, a pre-release and the Mac app are newer than the newest host.
  files.set("/releases", Buffer.from(JSON.stringify([rel("prism-client-v2.0.0"), rel("prism-host-v0.9.6"), rel("prism-host-v9.0.0", true), rel("prism-host-v8.0.0", false, true), rel("prism-host-v0.10.0"), rel("prism-host-v0.9.2")], null, 2)));
  // The source at the signed commit: where the skills come from when the bundle has none.
  const src = join(root, "src", `prism-${COMMIT}`, ".claude/skills");
  mkdirSync(join(src, "prism-setup"), { recursive: true });
  mkdirSync(join(src, "other"));
  writeFileSync(join(src, "prism-setup/SKILL.md"), "skill from the source");
  writeFileSync(join(src, "other/SKILL.md"), "not a setup skill");
  assert.equal(spawnSync("tar", ["-czf", join(root, "src.tgz"), "-C", join(root, "src"), `prism-${COMMIT}`]).status, 0);
  files.set(`/archive/${COMMIT}.tar.gz`, readFileSync(join(root, "src.tgz")));
});
after(() => {
  server.close();
  rmSync(root, { recursive: true, force: true });
});

interface Mac { arch?: string; appleFlag?: string; macos?: string; codesignFails?: boolean }

function machine(o: Mac = {}) {
  const dir = join(root, `mac-${n++}`);
  const bin = join(dir, "bin");
  const home = join(dir, "home");
  const tmp = join(dir, "tmp");
  for (const d of [bin, home, tmp]) mkdirSync(d, { recursive: true });
  exe(join(bin, "uname"), `#!/bin/sh\n[ "$1" = -m ] && echo ${o.arch ?? "arm64"} || echo Darwin\n`);
  exe(join(bin, "sysctl"), `#!/bin/sh\necho ${o.appleFlag ?? "1"}\n`);
  exe(join(bin, "sw_vers"), `#!/bin/sh\necho ${o.macos ?? "15.1"}\n`);
  exe(join(bin, "id"), "#!/bin/sh\necho 501\n");
  exe(join(bin, "sudo"), `#!/bin/sh\ntouch "${dir}/SUDO"\n`);
  exe(join(bin, "codesign"), `#!/bin/sh\nprintf '%s\\n' "$@" >"${dir}/codesign"\nexit ${o.codesignFails ? 1 : 0}\n`);
  // `plutil -extract KEY raw -o - FILE`: macOS's own where there is one, else the same answer.
  if (!existsSync("/usr/bin/plutil")) {
    exe(join(bin, "plutil"), `#!${process.execPath}\nlet v = JSON.parse(require("fs").readFileSync(process.argv[7], "utf8"));\nfor (const k of process.argv[3].split(".")) v = v?.[k];\nif (v === undefined || v === null) process.exit(1);\nconsole.log(String(v));\n`);
  }
  const swap: Array<[string, string]> = [
    ['PATH="/usr/bin:/bin:/usr/sbin:/sbin"', `PATH="${bin}:/usr/bin:/bin:/usr/sbin:/sbin"`],
    ['CURL_PROTO="=https"', 'CURL_PROTO="=http"'],
    ['API_URL="https://api.github.com/repos/omniharmonic/prism/releases?per_page=100"', `API_URL="${base}/releases"`],
    ['DOWNLOAD_URL="https://github.com/omniharmonic/prism/releases/download"', `DOWNLOAD_URL="${base}/download"`],
    ['SOURCE_URL="https://github.com/omniharmonic/prism/archive"', `SOURCE_URL="${base}/archive"`],
    ['RELEASE_KEY="RWTffPoAY3+ZjjYgyAgXfxYKXjFfPRbfoeTwswI4Hwe12GCzTV1qzmnt"', `RELEASE_KEY="${publicLine}"`],
  ];
  let text = SCRIPT;
  for (const [a, b] of swap) {
    assert.equal(text.split(a).length, 2, `${a} is in the script exactly once`);
    text = text.replace(a, () => b);
  }
  return { dir, home, tmp, text, prism: join(home, "Prism"), host: join(home, "Library/Application Support/Prism/Host") };
}

/** Run a program without blocking the fixture server, in a session of its own (no terminal to open). */
function run(cmd: string, args: string[], env: Record<string, string>, stdin = ""): Promise<{ code: number | null; out: string; err: string }> {
  return new Promise((done, fail) => {
    const c = spawn(cmd, args, { env, detached: true });
    let out = "";
    let err = "";
    c.stdout.on("data", (d) => (out += d));
    c.stderr.on("data", (d) => (err += d));
    c.on("error", fail);
    c.on("close", (code) => done({ code, out, err }));
    c.stdin.on("error", () => {});
    c.stdin.end(stdin);
  });
}

/** `curl … | bash -s -- args`. */
const pipe = (m: ReturnType<typeof machine>, args: string[] = [], o: { env?: Record<string, string>; text?: string } = {}) =>
  run("/bin/bash", ["-s", "--", ...args], { HOME: m.home, TMPDIR: m.tmp, PATH: "/usr/bin:/bin", ...o.env }, o.text ?? m.text);

/** Nothing unpacked, nothing left in the temp folder, no sudo. */
function untouched(m: ReturnType<typeof machine>) {
  assert.equal(existsSync(m.prism), false, "nothing was unpacked");
  assert.deepEqual(readdirSync(m.tmp), [], "the temp folder is empty");
  assert.equal(existsSync(join(m.dir, "SUDO")), false);
}

test("the key in the script is the committed release key", () => {
  const pub = readFileSync(resolve(import.meta.dirname, "../../../packaging/host/release/minisign.pub"), "utf8").trim().split("\n")[1]!;
  assert.ok(SCRIPT.includes(`RELEASE_KEY="${pub}"`));
});

test("no terminal: the newest published host is checked and unpacked, and the next command is printed", async () => {
  const m = machine();
  const r = await pipe(m);
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(readdirSync(m.prism).sort(), [".claude", "prism-host-0.10.0-darwin-arm64"], "0.10.0, not the draft, the pre-release or the Mac app");
  assert.equal(readFileSync(join(m.prism, ".claude/skills/prism-setup/SKILL.md"), "utf8"), "bundled skill");
  assert.match(r.out, /no terminal/);
  assert.ok(r.out.includes(`"${m.prism}/prism-host-0.10.0-darwin-arm64/bin/prism" setup --owner-email`));
  assert.ok(r.out.includes('claude "set up Prism"'));
  assert.doesNotMatch(r.out, /FAKE-SETUP/);
  assert.match(readFileSync(join(m.dir, "codesign"), "utf8"), /--strict\n-R\n=anchor apple generic and certificate leaf\[subject\.OU\]/);
  assert.deepEqual(readdirSync(m.tmp), []);
  assert.equal((await pipe(m)).code, 0, "a second run replaces its own unpacked bundle");
});

test("PRISM_VERSION and PRISM_DIR; a bundle without skills gets them from the signed commit", { skip: process.platform !== "darwin" && "the pattern is for macOS tar" }, async () => {
  const m = machine();
  const dir = join(m.dir, "some where");
  const r = await pipe(m, ["--no-setup"], { env: { PRISM_VERSION: "0.9.6", PRISM_DIR: dir + "/" } });
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(readdirSync(dir).sort(), [".claude", "prism-host-0.9.6-darwin-arm64"]);
  assert.deepEqual(readdirSync(join(dir, ".claude/skills")), ["prism-setup"], "only the setup skills");
  assert.equal(readFileSync(join(dir, ".claude/skills/prism-setup/SKILL.md"), "utf8"), "skill from the source");
  assert.equal(existsSync(m.prism), false);
});

test("a terminal: asks for the email and starts the setup with the terminal as its input", { skip: !existsSync("/usr/bin/expect") && "needs expect" }, async () => {
  const m = machine();
  writeFileSync(join(m.dir, "install.sh"), m.text);
  const script = `set timeout 60\nspawn /bin/sh -c "cat '${m.dir}/install.sh' | /bin/bash"\nexpect "Your email address: "\nsend "nonsense\\r"\nexpect "Your email address: "\nsend "ana@example.com\\r"\nexpect eof\nexit [lindex [wait] 3]\n`;
  const r = await run("/usr/bin/expect", ["-c", script], { HOME: m.home, TMPDIR: m.tmp, PATH: "/usr/bin:/bin", TERM: "dumb" });
  assert.match(r.out, /FAKE-SETUP stdin=terminal setup --owner-email ana@example\.com/);
  // Not the alias /dev/tty: bun, which asks for Parachute's password, cannot read from it.
  assert.match(r.out, /DEVICE \/dev\/ttys\d+/);
  assert.match(r.out, /set up Prism/);
  assert.equal(r.code, 0, "a setup that waits for the person (12) is not a failed install");
});

test("--dry-run says what it would do and changes nothing", async () => {
  const m = machine();
  const r = await pipe(m, ["--dry-run"]);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /Dry run/);
  assert.ok(r.out.includes(`${m.prism}/prism-host-0.10.0-darwin-arm64`));
  untouched(m);
});

test("Intel, old macOS and an unknown option are refused in plain words", async () => {
  for (const [mac, args, why] of [
    [{ arch: "x86_64", appleFlag: "0" }, [], /Apple silicon/],
    [{ macos: "13.7.1" }, [], /macOS 14 or newer. This Mac has macOS 13\.7\.1/],
    [{}, ["--frobnicate"], /unknown option/],
  ] as Array<[Mac, string[], RegExp]>) {
    const m = machine(mac);
    const r = await pipe(m, args);
    assert.equal(r.code, 1);
    assert.match(r.err, why);
    untouched(m);
  }
  assert.equal((await pipe(machine({ arch: "x86_64", appleFlag: "1" }), ["--dry-run"])).code, 0, "Rosetta on Apple silicon is fine");
});

test("a bad checksum, signature or publisher: refused, nothing unpacked", async () => {
  // Another archive that unpacks: GNU gzip calls one with a stray byte damaged, before the signature is looked at.
  const swapped = release("0.8.0", { withSkills: true });
  const evil = files.get(`${swapped.at}/${swapped.name}.tar.gz`)!;
  const { at, name } = release("0.8.0");
  const good = new Map([...files].filter(([k]) => k.startsWith(at)));
  const sums = `${at}/SHA256SUMS`;
  const tar = `${at}/${name}.tar.gz`;
  const other = generateKeyPairSync("ed25519").privateKey;
  const comment = `prism-host 0.8.0 ${COMMIT}`;
  assert.notEqual(sha256(evil), sha256(good.get(tar)!));
  const evilSums = Buffer.from(`${sha256(evil)}  ${name}.tar.gz\n`);
  const cases: Array<[string, () => void, RegExp, Mac?]> = [
    ["another tarball", () => files.set(tar, evil), /checksum/],
    ["tarball and sums replaced together", () => (files.set(tar, evil), files.set(sums, evilSums)), /signature could not be confirmed/],
    ["signed with another key", () => files.set(`${sums}.minisig`, minisign(good.get(sums)!, comment, other)), /signature could not be confirmed/],
    ["the signature of another version", () => files.set(`${sums}.minisig`, minisign(good.get(sums)!, `prism-host 0.7.0 ${COMMIT}`)), /signature could not be confirmed/],
    ["no signature", () => files.delete(`${sums}.minisig`), /could not download SHA256SUMS\.minisig/],
    ["not the publisher's Node", () => {}, /not signed by Prism's publisher/, { codesignFails: true }],
  ];
  for (const [what, breakIt, why, mac] of cases) {
    for (const [k, v] of good) files.set(k, v);
    breakIt();
    const m = machine(mac);
    const r = await pipe(m, [], { env: { PRISM_VERSION: "0.8.0" } });
    assert.equal(r.code, 1, what);
    assert.match(r.err, why, what);
    untouched(m);
  }
});

/** A Mac with Prism `current` installed, whose CLI notes how it was called and ends as told. */
function installed(current: string, o: { code?: number; result?: string; status?: object; knowsFor?: "yes" | "after update" } = {}) {
  const m = machine();
  mkdirSync(join(m.host, "bin"), { recursive: true });
  writeFileSync(join(m.host, "state.json"), JSON.stringify({ current, previous: null }));
  writeFileSync(join(m.dir, "result"), o.result ?? "status: updated\n");
  writeFileSync(join(m.dir, "status"), JSON.stringify(o.status ?? { server: { live: true }, apps: [{ app: "prism", ready: true }] }));
  exe(
    join(m.host, "bin/prism"),
    `#!/bin/sh\nif [ "$1" = help ]; then ${o.knowsFor === "yes" ? "" : o.knowsFor ? `[ ! -e "${m.dir}/called" ] || ` : "false && "}echo "setup --for APPS"; exit 0; fi\n[ "$1" != status ] || { cat "${m.dir}/status"; exit 10; }\n[ -t 0 ] && echo terminal >"${m.dir}/stdin"\nprintf '%s\\n' "$@" >"${m.dir}/called"\nfor f; do :; done\nls "$(dirname "$f")" >"${m.dir}/beside"\necho "step: working" >&2\ncat "${m.dir}/result"\nexit ${o.code ?? 0}\n`,
  );
  const called = () => (existsSync(join(m.dir, "called")) ? readFileSync(join(m.dir, "called"), "utf8").trim().split("\n") : null);
  return { ...m, called };
}

/** The script in a real terminal, answering the update question. */
async function answer(m: ReturnType<typeof machine>, reply: string, env: Record<string, string> = {}, text = m.text) {
  writeFileSync(join(m.dir, "install.sh"), text);
  const script = `set timeout 60\nspawn /bin/sh -c "cat '${m.dir}/install.sh' | /bin/bash"\nexpect {\n  -ex {now? [y/N] } { send "${reply}\\r"; expect eof }\n  eof {}\n}\nexit [lindex [wait] 3]\n`;
  const r = await run("/usr/bin/expect", ["-c", script], { HOME: m.home, TMPDIR: m.tmp, PATH: "/usr/bin:/bin", TERM: "dumb", ...env });
  return { ...r, out: r.out.replace(/\r/g, "") };
}
const needsExpect = { skip: !existsSync("/usr/bin/expect") && "needs expect" };

test("already installed, no terminal: nothing changes, and it says how to update", async () => {
  const m = installed("0.9.6");
  const r = await pipe(m);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /Prism 0\.9\.6 is already installed/);
  assert.match(r.out, /Nothing was changed\. To update to 0\.10\.0/);
  assert.ok(r.out.includes(`"${m.host}/bin/prism" update prism-host-0.10.0-darwin-arm64.tar.gz`));
  assert.doesNotMatch(r.out, /\[y\/N\]/);
  assert.equal(m.called(), null);
  untouched(m);
});

test("already installed: the newest, a newer one, and GitHub out of reach are all left alone, terminal or not", needsExpect, async () => {
  for (const [current, env, why] of [
    ["0.10.0", {}, /It is the newest version\. Nothing was changed/],
    ["0.11.0", {}, /It is newer than 0\.10\.0\. Nothing was changed: this never goes back/],
    ["0.10.0", { PRISM_VERSION: "0.9.6" }, /It is newer than 0\.9\.6\. Nothing was changed/],
  ] as Array<[string, Record<string, string>, RegExp]>) {
    const m = installed(current);
    for (const r of [await answer(m, "y", env), await pipe(m, [], { env })]) {
      assert.equal(r.code, 0, r.out + r.err);
      assert.match(r.out, why);
      assert.doesNotMatch(r.out, /\[y\/N\]|To update/);
    }
    assert.equal(m.called(), null);
    untouched(m);
  }
  const m = installed("0.9.6");
  const r = await answer(m, "y", {}, m.text.replace(`${base}/releases`, `${base}/nothing-here`));
  assert.equal(r.code, 0);
  assert.match(r.out, /could not be looked up .*Nothing was changed/);
  assert.equal(m.called(), null);
});

test("an older install, and no: nothing is downloaded or changed; only y or yes is a yes", needsExpect, async () => {
  for (const reply of ["", "n", "yep"]) {
    const m = installed("0.9.6");
    const r = await answer(m, reply);
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /Update Prism 0\.9\.6 to 0\.10\.0 now\? \[y\/N\]/);
    assert.match(r.out, /Nothing was changed\. To update to 0\.10\.0/);
    assert.doesNotMatch(r.out, /Downloading/);
    assert.equal(m.called(), null);
    untouched(m);
  }
});

test("an older install, and yes: checked, then given to the installed CLI's own update; the skills are refreshed", needsExpect, async () => {
  const m = installed("0.9.6", { result: "status: updated\nbackup: /b/pre-update\n" });
  mkdirSync(join(m.prism, ".claude/skills/prism-setup"), { recursive: true });
  writeFileSync(join(m.prism, ".claude/skills/prism-setup/SKILL.md"), "old skill");
  const r = await answer(m, "y");
  assert.equal(r.code, 0, r.out);
  const args = m.called()!;
  assert.deepEqual(args.slice(0, 3), ["update", "--prefix", m.host]);
  assert.match(args[3]!, /\/prism-host-0\.10\.0-darwin-arm64\.tar\.gz$/);
  assert.equal(args.length, 4, "no flag that loosens a check");
  const beside = readFileSync(join(m.dir, "beside"), "utf8").split("\n");
  assert.ok(beside.includes("SHA256SUMS") && beside.includes("SHA256SUMS.minisig"), "where every CLI since 0.9.1 looks for them");
  assert.match(r.out, /Prism is updated: 0\.9\.6 to 0\.10\.0\.\nBackup from before the update: \/b\/pre-update/);
  assert.equal(readFileSync(join(m.prism, ".claude/skills/prism-setup/SKILL.md"), "utf8"), "bundled skill");
  assert.deepEqual(readdirSync(m.prism), [".claude"]);
  assert.deepEqual(readdirSync(m.tmp), []);
});

test("installed, but the setup was not finished: offers to go on with it, before any update", needsExpect, async () => {
  const live = (prism: boolean) => ({ server: { live: true }, apps: [{ app: "prism", ready: prism }] });
  const go = async (m: ReturnType<typeof installed>, reply: string) => {
    writeFileSync(join(m.dir, "install.sh"), m.text);
    const script = `set timeout 60\nspawn /bin/sh -c "cat '${m.dir}/install.sh' | /bin/bash"\nexpect -ex {setup now? [Y/n] }\nsend "${reply}\\r"\nexpect {\n  -ex {now? [y/N] } { send "n\\r"; expect eof }\n  eof {}\n}\nexit [lindex [wait] 3]\n`;
    const r = await run("/usr/bin/expect", ["-c", script], { HOME: m.home, TMPDIR: m.tmp, PATH: "/usr/bin:/bin", TERM: "dumb" });
    return { ...r, out: r.out.replace(/\r/g, "") };
  };
  for (const [current, status, reply] of [["0.10.0", { server: { live: false } }, ""], ["0.10.0", live(false), "y"], ["0.9.6", live(false), "yes"]] as Array<[string, object, string]>) {
    const m = installed(current, { status, code: 12, result: "FAKE-SETUP\n" });
    const r = await go(m, reply);
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /is not ready yet[^]*FAKE-SETUP[^]*To go on, answer the questions in Terminal/);
    assert.deepEqual(m.called(), ["setup", "--prefix", m.host]);
    assert.ok(existsSync(join(m.dir, "stdin")), "the terminal is the setup's input");
    assert.doesNotMatch(r.out, /Downloading/);
    untouched(m);
  }
  const done = installed("0.10.0", { status: live(false), result: "FAKE-SETUP\n" });
  assert.match((await go(done, "")).out, /FAKE-SETUP\n\nTo update Prism later, paste the same line again\./);
  const no = installed("0.9.6", { status: live(false) });
  const r = await go(no, "n");
  assert.match(r.out, /Update Prism 0\.9\.6 to 0\.10\.0 now\?/);
  assert.equal(no.called(), null);
  // Without a terminal nothing is asked, and the way on is printed.
  const piped = await pipe(no);
  assert.doesNotMatch(piped.out, /\[Y\/n\]/);
  assert.match(piped.out, /To finish or repeat the setup: .*bin\/prism" setup/);
});

test("updating: a bad signature, checksum or download never reaches the installed Prism", needsExpect, async () => {
  const { at, name } = release("0.20.0");
  const good = new Map([...files].filter(([k]) => k.startsWith(at)));
  const sums = `${at}/SHA256SUMS`;
  const cases: Array<[() => void, RegExp]> = [
    [() => files.set(`${sums}.minisig`, minisign(good.get(sums)!, `prism-host 0.20.0 ${COMMIT}`, generateKeyPairSync("ed25519").privateKey)), /signature could not be confirmed/],
    [() => files.set(`${at}/${name}.tar.gz`, Buffer.from("other bytes")), /does not match its checksum/],
    [() => files.delete(`${at}/${name}.tar.gz`), /the download stopped/],
  ];
  for (const [breakIt, why] of cases) {
    for (const [k, v] of good) files.set(k, v);
    breakIt();
    const m = installed("0.9.6");
    const r = await answer(m, "yes", { PRISM_VERSION: "0.20.0" });
    assert.equal(r.code, 1, r.out);
    assert.match(r.out, /Prism was not updated: /);
    assert.match(r.out, why);
    assert.match(r.out, /Prism 0\.9\.6 is still here, unchanged\./);
    assert.equal(m.called(), null);
    untouched(m);
  }
});

test("updating: how the installed Prism's update ended is said plainly, with its exit code", needsExpect, async () => {
  for (const [code, result, why] of [
    [7, "status: rolled_back\nreason: no answer\n", /0\.10\.0 did not start properly, so this Mac is back on 0\.9\.6, which is running\.\nWhy: no answer/],
    [8, "status: rollback_failed\nreason: no answer\n", /neither did 0\.9\.6 after going back[^]*prism" logs/],
    [5, "status: verify_failed\nreason: not signed\n", /was not updated\. 0\.9\.6 is still here, unchanged\.\nWhy: not signed/],
    [1, "status: backup_failed\nreason: disk full\n", /was not updated\. 0\.9\.6 is still here, unchanged\.\nWhy: disk full/],
    [1, "", /stopped before it was done[^]*status/],
  ] as Array<[number, string, RegExp]>) {
    const m = installed("0.9.6", { code, result });
    const r = await answer(m, "y");
    assert.equal(r.code, code, r.out);
    assert.match(r.out, why);
    assert.doesNotMatch(r.out, /Prism is updated/);
    untouched(m); // no skills either
  }
});

test("GitHub cannot be asked, or something else is in the way: says so", async () => {
  const m = machine();
  const off = await pipe(m, [], { text: m.text.replace(`${base}/releases`, `${base}/nothing-here`) });
  assert.equal(off.code, 1);
  assert.match(off.err, /could not be looked up/);
  untouched(m);
  mkdirSync(join(m.prism, "prism-host-0.10.0-darwin-arm64"), { recursive: true });
  writeFileSync(join(m.prism, "prism-host-0.10.0-darwin-arm64/mine.txt"), "mine");
  const r = await pipe(m);
  assert.equal(r.code, 1);
  assert.match(r.err, /in the way/);
  assert.ok(existsSync(join(m.prism, "prism-host-0.10.0-darwin-arm64/mine.txt")));
});

test("a download of the script that is cut off anywhere runs nothing", async () => {
  const m = machine();
  const end = m.text.trimEnd().length;
  const cuts = new Set<number>();
  for (let i = 1; i <= 40; i++) cuts.add(end - i); // every cut inside the last line
  for (let i = 1; i < 30; i++) cuts.add(Math.floor((end * i) / 30));
  for (const cut of cuts) {
    const r = await pipe(m, ["--no-setup"], { text: m.text.slice(0, cut) });
    assert.equal(r.out, "", `cut at ${cut} of ${end}`);
    untouched(m);
  }
});

test("--for: a wrong name, or none, is refused with the four names; Minutes alone installs no server", async () => {
  for (const args of [["--for", "slack"], ["--for", ""], ["--for"], ["--for=comms,nope"]]) {
    const m = machine();
    const r = await pipe(m, args);
    assert.equal(r.code, 1, args.join(" "));
    assert.match(r.err, /prism, comms, omni (or|and) minutes/);
    untouched(m);
  }
  const m = machine({ arch: "x86_64", appleFlag: "0" });
  const r = await pipe(m, ["--for", "minutes"]);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /works on its own[\s\S]*for=minutes/);
  untouched(m);
});

/** In a terminal, with --for; `steps` are expect lines. */
async function withApps(m: ReturnType<typeof machine>, apps: string, steps: string, env: Record<string, string> = {}) {
  writeFileSync(join(m.dir, "install.sh"), m.text);
  const script = `set timeout 60\nspawn /bin/sh -c "cat '${m.dir}/install.sh' | /bin/bash -s -- --for ${apps}"\n${steps}\nexpect eof\nexit [lindex [wait] 3]\n`;
  const r = await run("/usr/bin/expect", ["-c", script], { HOME: m.home, TMPDIR: m.tmp, PATH: "/usr/bin:/bin", TERM: "dumb", ...env });
  return { ...r, out: r.out.replace(/\r/g, "") };
}
const EMAIL_STEP = 'expect "Your email address: "\nsend "ana@example.com\\r"';

test("--for reaches the setup of a new install; a version that does not know it is not given it", needsExpect, async () => {
  const a = await withApps(machine(), "Omni,comms,omni", EMAIL_STEP);
  assert.equal(a.code, 0, a.out);
  assert.match(a.out, /FAKE-SETUP stdin=terminal setup --owner-email ana@example\.com --for omni,comms\n/);
  assert.match(a.out, /setup --owner-email you@example\.com --for omni,comms\n/);
  const b = await withApps(machine(), "comms", EMAIL_STEP, { PRISM_VERSION: "0.9.6" });
  assert.match(b.out, /FAKE-SETUP stdin=terminal setup --owner-email ana@example\.com\n/);
});

test("--for on an install: adds the app; an older one is updated first, and only after a yes", needsExpect, async () => {
  const m = installed("0.10.0", { knowsFor: "yes" });
  const r = await withApps(m, "comms", "");
  assert.equal(r.code, 0, r.out);
  assert.deepEqual(m.called(), ["setup", "--for", "comms", "--prefix", m.host]);
  const quiet = installed("0.10.0", { knowsFor: "yes" });
  assert.match((await pipe(quiet, ["--for", "comms"])).out, /Nothing was changed\.[\s\S]*setup --for comms/);
  assert.equal(quiet.called(), null);

  const old = installed("0.9.6", { knowsFor: "after update" });
  const u = await withApps(old, "comms", 'expect -ex {now? [y/N] }\nsend "y\\r"');
  assert.equal(u.code, 0, u.out);
  assert.match(u.out, /Prism is updated: 0\.9\.6 to 0\.10\.0/);
  assert.deepEqual(old.called(), ["setup", "--for", "comms", "--prefix", old.host]);
  const no = installed("0.9.6", { knowsFor: "after update" });
  const n = await withApps(no, "comms", 'expect -ex {now? [y/N] }\nsend "n\\r"');
  assert.equal(no.called(), null);
  assert.match(n.out, /Choosing apps \(comms\) needs a newer Prism than 0\.9\.6\. Update first/);
});

test("--for pasted again later still offers the update first; a no goes on with the apps; a failed setup says so", needsExpect, async () => {
  const yes = installed("0.9.9", { knowsFor: "yes" });
  const u = await withApps(yes, "comms", 'expect -ex {Update Prism 0.9.9 to 0.10.0 now? [y/N] }\nsend "y\\r"');
  assert.match(u.out, /Prism is updated: 0\.9\.9 to 0\.10\.0[\s\S]*Setting it up for: comms/);
  assert.deepEqual(yes.called(), ["setup", "--for", "comms", "--prefix", yes.host]);
  const no = installed("0.9.9", { knowsFor: "yes" });
  const n = await withApps(no, "comms", 'expect -ex {now? [y/N] }\nsend "n\\r"');
  assert.equal(n.code, 0, n.out);
  assert.deepEqual(no.called(), ["setup", "--for", "comms", "--prefix", no.host]);
  const bad = installed("0.10.0", { knowsFor: "yes", code: 1 });
  const b = await withApps(bad, "comms", "");
  assert.equal(b.code, 1, b.out);
  assert.doesNotMatch(b.out, /Nothing was changed/);
});

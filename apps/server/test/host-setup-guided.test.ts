/**
 * `prism setup` with a person at the terminal (packaging/host/cli/guided.ts): each question and
 * each answer with a stand-in person, then whole runs in a real terminal (expect). The made-up Mac
 * is setup-world.ts; no real Parachute, launchd or network. What --json says is host-setup-golden.
 */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { parseArgs } from "../../../packaging/host/cli/args";
import { EXIT } from "../../../packaging/host/cli/exit-codes";
import { progressWriter } from "../../../packaging/host/cli/main";
import { APP_LINKS, type Person } from "../../../packaging/host/cli/guided";
import { forReader, nextStepFor } from "../../../packaging/host/cli/reach";
import { cmdSetup, setPasswordCommand, stockParachuteCommands } from "../../../packaging/host/cli/setup";
import { ADMIN_TOKEN, EMAIL, PORT, WRITE_TOKEN, calls, cleanUp, ctxFor, fakeSeed, installParachute, world, type World, type WorldOptions } from "./setup-world";

const REPO = resolve(import.meta.dirname, "../../..");
const worlds: World[] = [];
const mac = (o: WorldOptions = {}) => (worlds.push(world(o)), worlds.at(-1)!);
after(() => worlds.forEach(cleanUp));

const INSTALL = stockParachuteCommands().map((c) => c.run);

/** Answers in order (null = Ctrl-C); a question too many fails the test. `run` does what the command would. */
function person(answers: Array<string | null>, run: (command: string) => number = () => assert.fail("nothing should run")) {
  const said: string[] = [];
  const asked: string[] = [];
  const ran: string[] = [];
  const p: Person = {
    say: (t) => void said.push(t),
    ask: async (q) => {
      asked.push(q.trim());
      said.push(q);
      assert.ok(answers.length, `an answer for: ${q}`);
      return answers.shift()!;
    },
    run: async (c) => (ran.push(c), run(c)),
  };
  return { p, said, asked, ran, text: () => said.join("\n"), left: answers };
}

async function setup(w: World, who: ReturnType<typeof person> | null, args: string[] = [], deps = fakeSeed()) {
  const p = parseArgs(["setup", ...args], { bool: ["json", "dry-run", "no-signin", "no-launchd"], value: ["from", "owner-email", "port"] });
  let out = "";
  const ctx = { ...ctxFor(w), progress: progressWriter(p.flags.json === true, (_s, t) => (out += t)), ...(who ? { person: who.p } : {}) };
  const r = await cmdSetup(ctx, p, deps);
  const h = (r.human ?? {}) as { next?: string; resume?: string; guided?: string };
  return { r, h, out, all: [who?.text() ?? "", out, h.guided ?? [h.next, h.resume].join("\n")].join("\n") };
}
const APPS_QUESTION = "Type the numbers, like 2 or 2 3, or press Return for all four:";
const NEW = ["--port", String(PORT)];

/** The commands as they would go: Parachute appears, and its password is set. */
const works = (w: World) => (c: string) => {
  if (c === INSTALL[1]) installParachute(w.home);
  if (/auth set-password$/.test(c)) writeFileSync(join(w.layout.parachuteHome, "operator.token"), "t\n", { mode: 0o600 });
  return 0;
};
const signIn = (w: World) => void (w.checklist.find((s) => s.id === "owner")!.done = true);

test("guided, from nothing: the questions are asked here, the pinned commands run as they are, and one run ends signed in", async () => {
  const w = mac();
  const who = person(["", EMAIL, "y", ""], works(w));
  const ask = who.p.ask;
  who.p.ask = (q) => (/signed in/.test(q) && signIn(w), ask(q));
  const { r, h, out } = await setup(w, who, NEW);
  assert.equal(r.code, EXIT.OK, who.text());
  assert.deepEqual(who.asked, [APPS_QUESTION, "Your email address:", "Install it now? [y/N]", "Press Return here when you have signed in:"]);
  assert.deepEqual(who.ran, [...INSTALL, setPasswordCommand(join(w.home, ".bun/bin/parachute"), w.layout.parachuteHome).run]);
  assert.match(who.text(), /hub 0\.7\.19 and @openparachute\/vault 0\.7\.9/);
  assert.match(readFileSync(w.layout.envFile, "utf8"), new RegExp(`^OWNER_EMAIL=${EMAIL}$`, "m"));
  assert.equal(w.opened.length, 1);
  assert.equal(out, "", "the guided run speaks for itself");
  assert.match(h.guided!, /Your Prism Server is ready: http:\/\/localhost:9613/);
  for (const l of Object.values(APP_LINKS)) for (const u of [l.mac, l.iphone]) assert.ok(!u || h.guided!.includes(u), u);
  assert.equal(existsSync(w.layout.setupLock), false);
  // Again: nothing to ask, nothing to do.
  const again = await setup(w, person([]));
  assert.deepEqual([again.r.code, again.r.stoppedAt], [EXIT.OK, null]);
});

test("guided: no to the install (also just Return, or Ctrl-C) installs nothing and says how to go on; the next run asks again", async () => {
  const w = mac({ installed: true });
  for (const a of ["n", "", "yes please", null]) {
    const who = person([a]);
    const { r, h } = await setup(w, who);
    assert.deepEqual([r.code, r.stoppedAt, who.ran], [EXIT.NEEDS_PERSON, "vault", []]);
    assert.match(who.text(), /Nothing was installed\./);
    assert.match(h.guided!, /not finished\. Nothing is lost/);
    assert.ok(h.guided!.includes(`"${w.layout.prefix}/bin/prism" setup`));
    assert.doesNotMatch(h.guided!, /--from/);
    assert.equal(existsSync(w.layout.setupLock), false, "the lock is released");
  }
  assert.deepEqual(calls(w), []);
});

test("guided: an install command that fails stops there; one that ends well without Parachute does not loop", async () => {
  const w = mac({ installed: true });
  const fails = person(["y"], () => 1);
  assert.equal((await setup(w, fails)).r.code, EXIT.NEEDS_PERSON);
  assert.deepEqual(fails.ran, [INSTALL[0]], "the second command does not run after the first failed");
  assert.match(fails.text(), /That did not work/);
  const empty = person(["y"], () => 0);
  assert.equal((await setup(w, empty)).r.code, EXIT.NEEDS_PERSON);
  assert.match(empty.text(), /Parachute is still not there/);
});

test("guided: a password that is not set (failed or cancelled) can be tried again, or left for later", async () => {
  const w = mac({ installed: true, parachute: true });
  const later = person(["n"], () => 130);
  const r1 = await setup(w, later);
  assert.deepEqual([r1.r.code, r1.r.stoppedAt, later.ran.length], [EXIT.NEEDS_PERSON, "vault", 1]);
  assert.match(later.text(), /not set yet\. Try again\?/);
  assert.equal(calls(w).filter((c) => c.startsWith("vault create")).length, 1);

  let n = 0;
  const twice = person(["y", null], (c) => (n++ ? works(w)(c) : 1));
  const r2 = await setup(w, twice);
  assert.equal(twice.ran.length, 2);
  assert.equal(r2.r.code, EXIT.OK, "Parachute runs, and the server too; only the sign-in was left");
  assert.equal(calls(w).filter((c) => c.startsWith("vault create")).length, 1, "the vault was made once");
  assert.match(r2.h.guided!, /Still to do: sign in/);
});

test("guided: the email is asked until it is one, three times at most; none = nothing is installed", async () => {
  const bad = mac();
  const three = person(["", "nonsense", "a b@c.d", "x@y"]);
  const r = await setup(bad, three, NEW);
  assert.deepEqual([r.r.code, r.r.stoppedAt, three.asked.length], [EXIT.NEEDS_PERSON, "install", 4]);
  assert.equal(existsSync(bad.layout.prefix), false);
  assert.ok(r.h.guided!.includes(`"${bad.bundle}/bin/prism" setup`), "not installed yet: the unpacked CLI");

  const w = mac();
  const second = person(["", "nonsense", EMAIL, "n"]);
  await setup(w, second, NEW);
  assert.match(second.text(), /does not look like an email address/);
  assert.match(readFileSync(w.layout.envFile, "utf8"), new RegExp(`^OWNER_EMAIL=${EMAIL}$`, "m"));
});

test("guided sign-in: Return looks again without a second page, `new` opens one, `later` goes on; the browser not opening is said", async () => {
  const w = mac({ ready: true, token: true });
  const who = person(["", "new", "later"]);
  const { r, h } = await setup(w, who);
  assert.equal(w.opened.length, 2);
  assert.equal(r.code, EXIT.OK);
  assert.match(h.guided!, /Still to do: sign in and choose a password[\s\S]*bin\/prism" signin/);
  const link = w.opened[0]!;
  assert.ok(![who.text(), h.guided, JSON.stringify(r)].join().includes(link.split("token=")[1]!), "the link is only opened");

  const none = person(["later"]);
  const ctx = ctxFor(w);
  delete ctx.openUrl;
  await cmdSetup({ ...ctx, person: none.p }, parseArgs(["setup"], { bool: [], value: [] }), fakeSeed());
  assert.match(none.text(), /could not be opened/);
});

test("guided: two Parachutes, or one that is not Prism's, are explained and left alone", async () => {
  const two = mac({ ready: true, theirUnit: true });
  const a = person([]);
  const r = await setup(two, a);
  assert.deepEqual([r.r.code, r.r.stoppedAt, a.asked, a.ran], [EXIT.PRECONDITION, "vault", [], []]);
  assert.match(r.h.guided!, /Prism does not choose for you[\s\S]*launchctl bootout/);
  const theirs = mac({ installed: true, parachute: true, theirUnit: true });
  const b = person([]);
  const s = await setup(theirs, b);
  assert.deepEqual([s.r.code, s.r.stoppedAt, b.ran], [EXIT.NEEDS_PERSON, "vault", []]);
  assert.match(s.h.guided!, /does not answer at[\s\S]*launchctl kickstart/);
});

test("--json and --dry-run ask nothing, even with a person there", async () => {
  for (const flag of ["--json", "--dry-run"]) {
    const { r, all } = await setup(mac(), person([]), [flag]);
    assert.equal("human" in r, flag !== "--json");
    if (flag === "--json") assert.doesNotMatch(all, /"human"|"ask"/);
  }
});

test("what a person reads says you, in every scenario, and no token; the agent's words stay in --json", async () => {
  const runs: Array<[WorldOptions, string[], ((w: World) => void)?]> = [
    [{}, []],
    [{ installed: true }, []],
    [{ installed: true, parachute: true }, []],
    [{ installed: true, parachute: true }, ["--dry-run"]],
    [{ installed: true, parachute: true, theirUnit: true }, []],
    [{ installed: true, parachute: true }, [], (w) => (w.hubUp = true)],
    [{ ready: true, theirUnit: true }, []],
    [{ ready: true }, []],
    [{ ready: true, launchd: false }, []],
    [{ ready: true, token: true }, ["--no-signin"]],
    [{ ready: true, token: true }, ["--from", "owner"]],
  ];
  const agentWords = /the person|the agent\b|this chat|conversation\b.*never|their (phone|owner)|skill\b/i;
  for (const [o, args, change] of runs) {
    const w = mac(o);
    change?.(w);
    const { all } = await setup(w, null, args);
    assert.doesNotMatch(all, agentWords, JSON.stringify([o, args]));
    for (const t of [WRITE_TOKEN, ADMIN_TOKEN, "auth/local/signin"]) assert.ok(!all.includes(t));
  }
  const ts = [{ state: "missing" }, { state: "not-running" }, { state: "logged-out" }, { state: "too-old", version: "1.0" }, { state: "ready" }, { state: "ready", magicDns: true }, { state: "ready", magicDns: true, https: true }];
  for (const t of ts) {
    const s = forReader(nextStepFor(t as never, "funnel")!);
    assert.doesNotMatch(s, /ask the person|their/i);
    assert.match(s, /\. (Install|Open|Update|Turn|Allow) /);
  }
});

test("the app links are the ones on the home page and the download page", () => {
  for (const file of ["site/index.html", "site/download/index.html"]) {
    const page = readFileSync(join(REPO, file), "utf8");
    for (const l of Object.values(APP_LINKS)) for (const u of [l.mac, l.iphone]) assert.ok(!u || page.includes(`href="${u}"`), `${file}: ${u}`);
  }
});

test("without a terminal main() asks nothing", async () => {
  const w = mac();
  const r = spawnSync(process.execPath, ["--import", "tsx", join(import.meta.dirname, "setup-tty-driver.ts"), w.root + "-pipe", ...NEW], { cwd: resolve(import.meta.dirname, ".."), encoding: "utf8", input: "y\ny\ny\n" });
  worlds.push({ ...w, root: w.root + "-pipe" });
  assert.equal(r.status, EXIT.NEEDS_PERSON, r.stderr);
  assert.doesNotMatch(r.stdout + r.stderr, /Your email address: |\[y\/N\]/);
  assert.match(r.stdout, /waiting for you: install/);
});

// ── in a real terminal ───────────────────────────────────────────────────────

const needsExpect = { skip: !existsSync("/usr/bin/expect") && "needs expect" };

/** The CLI in a terminal, its input /dev/tty as install.sh gives it. `steps`: expect lines. */
function terminal(steps: string[], o: { files?: string[]; root?: string } = {}): Promise<{ code: number | null; out: string; root: string }> {
  const root = o.root ?? mkdtempSync(join(tmpdir(), "prism-guided-tty-"));
  if (!o.root) worlds.push({ root } as World);
  mkdirSync(root, { recursive: true });
  for (const f of o.files ?? []) writeFileSync(join(root, f), "");
  const driver = join(import.meta.dirname, "setup-tty-driver.ts");
  const script = [
    "set timeout 60",
    'proc want {s} { expect -ex $s {} timeout { puts "\\nNO: $s"; exit 99 } eof { puts "\\nEND BEFORE: $s"; exit 98 } }',
    `spawn /bin/sh -c "'${process.execPath}' --import tsx '${driver}' '${root}' --port ${PORT} </dev/tty"`,
    ...steps,
    'expect eof {} timeout { puts "\\nNO END"; exit 97 }',
    "exit [lindex [wait] 3]",
  ].join("\n");
  return new Promise((done, fail) => {
    const c = spawn("/usr/bin/expect", ["-c", script], { cwd: resolve(import.meta.dirname, ".."), env: { PATH: "/usr/bin:/bin", HOME: root, TERM: "dumb" }, detached: true });
    let out = "";
    c.stdout.on("data", (d) => (out += d));
    c.stderr.on("data", (d) => (out += d));
    c.on("error", fail);
    c.on("close", (code) => done({ code, out: out.replace(/\r/g, ""), root }));
    c.stdin.end();
  });
}

test("in a terminal, from nothing to signed in: email, the install, Parachute's own password questions, the sign-in", needsExpect, async () => {
  const r = await terminal([
    "want {all four: }", "send \"\\r\"",
    "want {Your email address: }", "send \"nonsense\\r\"",
    "want {Your email address: }", `send "${EMAIL}\\r"`,
    "want {Install it now? [y/N] }", "send \"y\\r\"",
    "want {New password: }", "send \"hunter2-secret\\r\"",
    "want {Confirm password: }", "send \"hunter2-secret\\r\"",
    "want {Create admin \"owner\"? [y/N] }", "send \"y\\r\"",
    "want {when you have signed in: }", "send \"\\r\"",
  ]);
  if (process.env.SHOW_GUIDED) process.stderr.write(r.out);
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /bun was installed[\s\S]*Admin created\.[\s\S]*✓ Parachute is running[\s\S]*✓ You have a password[\s\S]*Your Prism Server is ready/);
  assert.doesNotMatch(r.out, /hunter2/, "the password is never shown");
  const files = spawnSync("grep", ["-rl", "hunter2", r.root], { encoding: "utf8" });
  assert.equal(files.stdout, "", "nor written anywhere");
  assert.deepEqual(readFileSync(join(r.root, "home/calls"), "utf8").trim().split("\n").slice(0, 2), ["curl -fsSL https://bun.sh/install", `bun ${INSTALL[1]!.split("/bun ")[1]}`]);
});

test("in a terminal: Ctrl-C at the question, and at Parachute's password, leaves no lock and says how to go on", needsExpect, async () => {
  const q = await terminal(["want {all four: }", "send \"\\r\"", `want {Your email address: }`, `send "${EMAIL}\\r"`, "want {Install it now? [y/N] }", "send \"\\003\""]);
  assert.equal(q.code, EXIT.NEEDS_PERSON, q.out);
  assert.match(q.out, /Nothing was installed\.[\s\S]*Nothing is lost/);
  assert.equal(existsSync(join(q.root, "Host/.setup.lock")), false);

  const pw = await terminal(["want {all four: }", "send \"\\r\"", `want {Your email address: }`, `send "${EMAIL}\\r"`, "want {Install it now? [y/N] }", "send \"y\\r\"", "want {New password: }", "send \"\\003\"", "want {Try again? [y/N] }", "send \"n\\r\""]);
  assert.equal(pw.code, EXIT.NEEDS_PERSON, pw.out);
  assert.equal(existsSync(join(pw.root, "Host/.setup.lock")), false);
});

test("in a terminal: no network is not taken for an install", needsExpect, async () => {
  const r = await terminal(["want {all four: }", "send \"\\r\"", `want {Your email address: }`, `send "${EMAIL}\\r"`, "want {Install it now? [y/N] }", "send \"y\\r\""], { files: ["offline"] });
  assert.equal(r.code, EXIT.NEEDS_PERSON, r.out);
  assert.match(r.out, /Could not resolve host[\s\S]*That did not work/);
});

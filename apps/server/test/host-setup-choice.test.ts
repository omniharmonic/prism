/**
 * Which apps the person wants (`prism setup --for`, and the guided question): what it changes in
 * the run, what it never changes, and what the ending lists. The made-up Mac is setup-world.ts.
 */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";

import { parseArgs } from "../../../packaging/host/cli/args";
import { parseAnswer, parseApps, readChoice } from "../../../packaging/host/cli/choice";
import { CliError, EXIT } from "../../../packaging/host/cli/exit-codes";
import type { Person } from "../../../packaging/host/cli/guided";
import { setKeys } from "../../../packaging/host/cli/hostenv";
import { cmdSetup } from "../../../packaging/host/cli/setup";
import { EMAIL, PORT, cleanUp, ctxFor, fakeSeed, world, type World, type WorldOptions } from "./setup-world";

const worlds: World[] = [];
const mac = (o: WorldOptions = {}) => (worlds.push(world(o)), worlds.at(-1)!);
after(() => worlds.forEach(cleanUp));

async function setup(w: World, args: string[], answers?: Array<string | null>) {
  const p = parseArgs(["setup", ...args], { bool: ["json", "dry-run", "no-signin"], value: ["for", "from", "owner-email", "port"] });
  const said: string[] = [];
  const person: Person = { say: (t) => void said.push(t), ask: async (q) => (assert.ok(answers!.length, q), answers!.shift()!), run: async () => assert.fail("nothing should run") };
  const r = await cmdSetup({ ...ctxFor(w), ...(answers ? { person } : {}) }, p, fakeSeed());
  return { r, said: said.join("\n"), end: (r.human as { guided?: string } | undefined)?.guided ?? "" };
}
const env = (w: World) => readFileSync(w.layout.envFile, "utf8");
const ready = () => {
  const w = mac({ ready: true, token: true });
  w.checklist.find((s) => s.id === "owner")!.done = true;
  return w;
};
/** Comms on, as the real checklist would say it. */
const commsOn = (w: World, detail: string) => Object.assign(w.checklist.find((s) => s.id === "comms")!, { detail });

test("names and answers: the four apps, any order, always listed the same; anything else is refused", () => {
  assert.deepEqual(parseApps("Omni, comms,omni"), ["comms", "omni"]);
  for (const bad of ["", " , ", "slack", "comms,slack"]) assert.throws(() => parseApps(bad), (e: CliError) => e.code === EXIT.USAGE && /prism, comms, omni, minutes/.test(e.message));
  assert.deepEqual(parseAnswer("2 3"), ["comms", "omni"]);
  assert.deepEqual(parseAnswer("omni"), ["omni"]);
  assert.deepEqual(parseAnswer(""), ["prism", "comms", "omni", "minutes"]);
  for (const no of ["5", "0", "both", "23"]) assert.equal(parseAnswer(no), null, no);
});

test("a wrong name changes nothing", async () => {
  const w = mac();
  await assert.rejects(setup(w, ["--for", "slack", "--owner-email", EMAIL]), /--for takes/);
  assert.equal(existsSync(w.layout.prefix), false);
});

test("Minutes alone: no server, only the app", async () => {
  for (const [args, answers] of [[["--for", "minutes"], undefined], [["--for", "minutes"], []], [[], ["4"]]] as Array<[string[], string[] | undefined]>) {
    const w = mac();
    const { r, end } = await setup(w, args, answers);
    assert.equal(r.code, EXIT.OK);
    assert.match(end, /works on its own[\s\S]*minutes-releases[\s\S]*testflight/);
    assert.equal(existsSync(w.layout.prefix), false);
  }
});

test("the question: asked again when not understood; Ctrl-C installs nothing; never asked on an install or with --for", async () => {
  const w = mac();
  const stopped = await setup(w, [], ["9", null]);
  assert.equal(stopped.r.code, EXIT.NEEDS_PERSON);
  assert.match(stopped.said, /numbers from 1 to 4/);
  assert.match(stopped.end, /Nothing was installed/);
  assert.equal(existsSync(w.layout.prefix), false);
  await setup(mac(), ["--for", "comms", "--port", String(PORT)], [""]); // the email question only
  await setup(ready(), [], []);
});

test("only Comms: kept, its reading side on and no send switch; the ending has only Comms' steps, in order", async () => {
  const w = ready();
  const before = env(w);
  commsOn(w, "Comms is on, but there are no conversations in it yet.");
  const { r, end } = await setup(w, ["--for", "comms"], []);
  assert.equal(r.code, EXIT.OK);
  assert.deepEqual(readChoice(w.layout), ["comms"]);
  assert.deepEqual(env(w).split("\n").filter((l) => !before.includes(l)), ["COMMS_ENABLED=true"]);
  assert.match(end, /1\. Connect your messages[\s\S]*2\. Only for an iPhone or another Mac[\s\S]*3\. Install Comms, and sign in to http:\/\/localhost:9613[\s\S]*comms-oss[\s\S]*testflight[\s\S]*macOS 26/);
  assert.doesNotMatch(end, /Hermes|Install (Omni|Prism|Minutes)/);
  assert.equal((r.steps as Array<{ id: string; state: string }>).find((s) => s.id === "mac-client")!.state, "skipped");
});

test("only Omni: Comms stays off; the agent comes before the app", async () => {
  const w = ready();
  const { end } = await setup(w, ["--for", "omni"], []);
  assert.doesNotMatch(env(w), /^COMMS_ENABLED=true/m);
  assert.match(end, /1\. Give Omni its agent[\s\S]*Hermes[\s\S]*Install Omni/);
  assert.doesNotMatch(end, /Install Comms|Connect your messages/);
});

test("adding an app later keeps the first; a plain run remembers both", async () => {
  const w = ready();
  await setup(w, ["--for", "omni"], []);
  await setup(w, ["--for", "comms"], []);
  assert.deepEqual(readChoice(w.layout), ["comms", "omni"]);
  const { end } = await setup(w, [], []);
  assert.match(end, /Install Comms[\s\S]*Install Omni/);
  assert.match(end, /To add another app later \(prism, minutes\)/);
});

test("Comms turned off by hand stays off: on a plain run, for another app, and when Comms is named again", async () => {
  const w = ready();
  await setup(w, ["--for", "comms"], []);
  writeFileSync(w.layout.envFile, setKeys(env(w), [["COMMS_ENABLED", "false"]]));
  await setup(w, [], []);
  const { end } = await setup(w, ["--for", "omni"], []);
  assert.match(env(w), /^COMMS_ENABLED=false$/m);
  assert.match(end, /Turn messaging on/);
  // The install line pasted again (to update) is not a wish to turn it back on; the ending says how.
  const again = await setup(w, ["--for", "comms"], []);
  assert.match(env(w), /^COMMS_ENABLED=false$/m);
  assert.match(again.end, /Turn messaging on/);
});

test("without an email address the next command keeps the choice", async () => {
  const w = mac();
  const { r } = await setup(w, ["--for", "comms,omni", "--json"], []);
  assert.equal(r.code, EXIT.NEEDS_PERSON);
  assert.match(JSON.stringify(r), /--owner-email <email> --for comms,omni --from install/);
});

test("the server reads the switch: restarted for it, also when an earlier run stopped first, or --from is later", async () => {
  const w = ready();
  await setup(w, ["--no-signin"], []); // the server runs, Comms off
  const step = async (args: string[]) => (((await setup(w, args)).r.steps as Array<{ id: string; detail?: string }>).find((s) => s.id === "server")?.detail ?? "");
  assert.match(await step(["--for", "comms", "--from", "owner"]), /^restarted/);
  assert.match(await step([]), /^restarted/, "the checklist still says off");
  commsOn(w, "Comms is on.");
  assert.match(await step([]), /^running/);
});

test("--dry-run writes nothing; without --for the summary says nothing of apps chosen", async () => {
  const w = ready();
  const before = [env(w), readFileSync(w.layout.state, "utf8")];
  await setup(w, ["--for", "comms", "--dry-run"]);
  assert.deepEqual([env(w), readFileSync(w.layout.state, "utf8")], before);
  assert.equal("chosen" in (await setup(w, [])).r, false);
});

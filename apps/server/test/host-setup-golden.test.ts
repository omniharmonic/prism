/**
 * `prism setup --json` is a contract: an agent (the prism-setup skill) reads its lines. Every byte
 * it writes, and its exit code, against fixtures/setup-json-golden.json, which was recorded from
 * 0.9.8 before the guided setup existed. A deliberate change: SETUP_GOLDEN=write, and read the diff.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { parseArgs } from "../../../packaging/host/cli/args";
import { CliError, EXIT } from "../../../packaging/host/cli/exit-codes";
import { cmdSetup } from "../../../packaging/host/cli/setup";
import { progressWriter } from "../../../packaging/host/cli/main";
import { EMAIL, PORT, cleanUp, ctxFor, fakeSeed, world, type World, type WorldOptions } from "./setup-world";

const FILE = join(import.meta.dirname, "fixtures/setup-json-golden.json");
const open = (w: World, ids: string[]) => void w.checklist.forEach((s) => ids.includes(s.id) && (s.done = true));

const SCENARIOS: Record<string, [WorldOptions, string[], ((w: World) => void)?]> = {
  "no email": [{}, []],
  "a Mac that is too old": [{}, [], (w) => (w.macos = "12.0")],
  "from nothing, no Parachute": [{}, ["--owner-email", EMAIL, "--port", String(PORT)]],
  "a bad email": [{}, ["--owner-email", "nonsense"]],
  "no Parachute": [{ installed: true }, []],
  "no Parachute admin": [{ installed: true, parachute: true }, []],
  "no Parachute admin, without launchd": [{ installed: true, parachute: true, launchd: false }, []],
  "Parachute's own unit, not answering": [{ installed: true, parachute: true, theirUnit: true }, []],
  "two Parachutes": [{ ready: true, theirUnit: true }, []],
  "a hub without a vault": [{ installed: true, parachute: true }, [], (w) => (w.hubUp = true)],
  "someone else's Parachute": [{ installed: true, parachute: true }, [], (w) => (w.vaultUp = true)],
  "everything up to the sign-in": [{ ready: true }, []],
  "without launchd: start the server": [{ ready: true, launchd: false }, []],
  "sign-in, and the browser cannot be opened": [{ ready: true, token: true }, ["--from", "server"], (w) => (w.opened = null as never)],
  "--no-signin": [{ ready: true, token: true }, ["--from", "server", "--no-signin"]],
  "the server is not running": [{ ready: true, token: true }, ["--from", "owner"]],
  "signed in, a phone too": [{ ready: true, token: true }, ["--from", "server"], (w) => open(w, ["owner", "device", "reachable", "integration:github", "minutes"])],
  "Comms on, nobody signed in": [{ ready: true, token: true }, ["--from", "owner"], (w) => ((w.serverUp = true), open(w, ["owner", "comms"]), w.checklist.push({ id: "comms-device", group: "comms", done: false, detail: "No Comms app has signed in yet." }))],
  "a dry run on nothing": [{}, ["--owner-email", EMAIL, "--dry-run"]],
  "a dry run on an install": [{ installed: true, parachute: true }, ["--dry-run"]],
  "an unknown step": [{ installed: true }, ["--from", "nope"]],
};

async function run(o: WorldOptions, args: string[], change?: (w: World) => void) {
  const w = world(o);
  try {
    const ctx = ctxFor(w);
    change?.(w);
    if (w.opened === null) delete ctx.openUrl;
    let out = "";
    const progress = progressWriter(true, (_s, t) => (out += t));
    const p = parseArgs(["setup", "--json", ...args], { bool: ["json", "dry-run", "no-signin", "no-launchd"], value: ["from", "owner-email", "port"] });
    let code: number;
    try {
      // As main() ends a --json run.
      const r = await cmdSetup({ ...ctx, progress }, p, fakeSeed());
      code = r.code;
      out += JSON.stringify({ ok: r.code === EXIT.OK, command: "setup", ...r }) + "\n";
    } catch (e) {
      code = (e as CliError).code;
      out += JSON.stringify({ ok: false, command: "setup", code, error: (e as Error).message }) + "\n";
    }
    return { code, lines: out.replaceAll(w.root, "<root>").replaceAll(`"pid":${process.pid}`, '"pid":0').trimEnd().split("\n") };
  } finally {
    cleanUp(w);
  }
}

test("prism setup --json: every line and exit code is what it was", async () => {
  const got: Record<string, unknown> = {};
  for (const [name, [o, args, change]] of Object.entries(SCENARIOS)) got[name] = await run(o, args, change);
  if (process.env.SETUP_GOLDEN === "write") writeFileSync(FILE, JSON.stringify(got, null, 1) + "\n");
  const want = JSON.parse(readFileSync(FILE, "utf8")) as typeof got;
  assert.deepEqual(Object.keys(got), Object.keys(want));
  for (const name of Object.keys(want)) assert.deepEqual(got[name], want[name], name);
});

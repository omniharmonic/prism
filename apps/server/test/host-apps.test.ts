/**
 * What each app still needs, in plain words (packaging/host/cli/apps.ts): the end of `prism setup`
 * and `prism status`. The checklist is the server's real one (setup-status.ts), from facts.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { describeApps, type AppFacts, type AppStatus } from "../../../packaging/host/cli/apps";
import { progressWriter } from "../../../packaging/host/cli/main";
import { setupStatus, type SetupFacts } from "../src/setup-status";

const server = (over: Partial<SetupFacts> = {}): AppFacts["checklist"] => {
  const st = setupStatus({ vaultReachable: true, secretsAvailable: true, emailConfigured: false, ownerHasPassword: true, appOrigin: "https://prism.example.net", agentTokens: 0, agentTokenUsed: false, devices: 0, integrations: {}, ...over });
  return { ok: true, ...st };
};
const facts = (over: Partial<AppFacts> = {}): AppFacts => ({ checklist: server(), address: "https://prism.example.net", omniOn: false, hermes: { found: false, answers: false }, ...over });
const by = (apps: AppStatus[]) => Object.fromEntries(apps.map((a) => [a.app, a])) as Record<AppStatus["app"], AppStatus>;
const bb = { enabled: false, urlAccepted: false, credential: false, answers: null };

test("a fresh server: Prism ready, Comms off and how to turn it on, Omni needs Hermes, Minutes needs nothing", () => {
  const a = by(describeApps(facts()));
  assert.deepEqual([a.prism.ready, a.comms.ready, a.omni.ready, a.minutes.ready], [true, false, false, true]);
  assert.match(a.prism.says, /https:\/\/prism\.example\.net/);
  assert.match(a.comms.next!, /COMMS_ENABLED=true/);
  assert.match(a.omni.says, /no Hermes was found/);
  assert.match(a.omni.next!, /hermes-agent/);
  assert.match(a.minutes.says, /on its own/);
});

test("the server does not answer: Prism says why, the others wait, Minutes does not", () => {
  const a = by(describeApps(facts({ checklist: { ok: false, why: "the server does not answer" } })));
  assert.equal(a.prism.ready, false);
  assert.match(a.prism.next!, /prism start/);
  assert.match(a.comms.says, /waits for the Prism Server/);
  assert.match(a.omni.says, /waits for the Prism Server/);
  assert.equal(a.minutes.ready, true);
});

test("Prism: an unfinished core step is named, with the command that resumes there", () => {
  const a = by(describeApps(facts({ checklist: server({ ownerHasPassword: false }) })));
  assert.equal(a.prism.ready, false);
  assert.equal(a.prism.next, "prism setup --from owner");
});

test("Comms: no conversations, then no app, then ready", () => {
  const comms = (threads: number, devices: number) => by(describeApps(facts({ checklist: server({ comms: { enabled: true, threads, devices, bluebubbles: bb } }) }))).comms;
  assert.match(comms(0, 0).says, /no conversations/);
  assert.match(comms(3, 0).next!, /install Comms/);
  assert.equal(comms(3, 1).ready, true);
});

test("Omni: Hermes found but not connected, on but silent, no app yet, ready; never ready while Hermes is silent", () => {
  const omni = (o: Partial<AppFacts>, devices = 0) => by(describeApps(facts({ checklist: server({ omni: { enabled: !!o.omniOn, devices } }), ...o }))).omni;
  assert.match(omni({ hermes: { found: true, answers: false } }).says, /not connected/);
  assert.match(omni({ omniOn: true, hermes: { found: true, answers: false } }, 1).says, /does not answer/);
  assert.equal(omni({ omniOn: true, hermes: { found: true, answers: false } }, 1).ready, false);
  assert.match(omni({ omniOn: true, hermes: { found: true, answers: true } }).next!, /install Omni/);
  assert.match(omni({ omniOn: true, hermes: { found: true, answers: true }, address: "http://localhost:8787" }).next!, /prism reach tailscale/);
  assert.equal(omni({ omniOn: true, hermes: { found: true, answers: true } }, 1).ready, true);
});

test("setup in a terminal shows the commands a step hands over", async () => {
  const out: string[] = [];
  progressWriter(false, (_s, t) => out.push(t))({ event: "step", id: "vault", state: "needs-person", title: "T", next: "run the command below", commands: [{ who: "person", run: "parachute auth set-password" }] });
  assert.match(out[0]!, /run the command below\n {6}parachute auth set-password\n$/);
});

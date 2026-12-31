/**
 * What each app has and still needs, in plain words: the end of `prism setup` and `prism status`.
 *
 * Prism, Comms and Minutes come from the server's own checklist (`setup-status.ts`, read through
 * `POST /auth/local/setup`), so this and Workspace settings → Connections never disagree. The server
 * cannot see whether a Hermes agent is on this Mac, so for Omni this looks: Hermes' home folder,
 * and whether its API answers. It only reads; nothing is turned on here.
 */
import { existsSync } from "node:fs";
import { join } from "node:path";
import { parseEnv } from "../../../apps/server/scripts/lib/env-file";
import { hostKeyFileFor, readHostKey, requestSetupStatus, type LocalSetupApp, type LocalSetupStep, type SigninFetch } from "../../../apps/server/scripts/lib/local-signin-client";
import { readTextOrNull } from "./fsutil";
import { serverBase } from "./health";
import type { Layout } from "./paths";
import type { Ctx } from "./commands";

export type Checklist = { ok: true; ready: boolean; steps: LocalSetupStep[]; ecosystem: LocalSetupApp[] } | { ok: false; status?: number; why: string };

/** The running server's checklist, through the host key. */
export async function readChecklist(ctx: Ctx, layout: Layout, port: number): Promise<Checklist> {
  const text = readTextOrNull(layout.envFile);
  const keyFile = hostKeyFileFor(text ? parseEnv(text) : {}, layout.config);
  if (!keyFile) return { ok: false, why: "this server keeps no host key" };
  const key = readHostKey(keyFile);
  if ("problem" in key) return { ok: false, why: key.problem };
  const r = await requestSetupStatus(ctx.fetch as unknown as SigninFetch, serverBase(port), key.key);
  if (r.ok) return r;
  return { ok: false, status: r.status, why: r.status === 404 ? "this server is older than `prism setup` (no /auth/local/setup)" : r.status ? `the server answered HTTP ${r.status}` : "the server does not answer" };
}

export interface AppStatus {
  app: "prism" | "comms" | "omni" | "minutes";
  name: string;
  ready: boolean;
  /** Where it stands, one sentence. */
  says: string;
  /** The one next step, when there is one. */
  next?: string;
}

export interface AppFacts {
  checklist: Checklist;
  /** The address the apps are given (APP_ORIGIN). */
  address: string;
  omniOn: boolean;
  /** A Hermes agent: its folder is on this Mac, and its API answers. */
  hermes: { found: boolean; answers: boolean };
}

export const HERMES_INSTALL = "https://github.com/NousResearch/hermes-agent#quick-install";

export function describeApps(f: AppFacts): AppStatus[] {
  const minutes = (says: string): AppStatus => ({ app: "minutes", name: "Minutes", ready: true, says });
  const cl = f.checklist;
  if (!cl.ok) {
    // The server writes its host key when it starts, so no key file means it has not started yet.
    const why = cl.why.startsWith("no host key at") ? "the server has not started yet" : cl.why.replace(/[.?]+$/, "");
    const waits = "waits for the Prism Server above.";
    return [
      { app: "prism", name: "Prism", ready: false, says: `not ready: ${why}.`, next: cl.status === undefined ? "prism start (if it does not come up: prism logs)" : "prism logs" },
      { app: "comms", name: "Comms", ready: false, says: waits },
      { app: "omni", name: "Omni", ready: false, says: waits },
      minutes("works on its own; it needs nothing from Prism."),
    ];
  }
  const step = (id: string) => cl.steps.find((s) => s.id === id);
  const ready = (app: string) => cl.ecosystem.find((a) => a.app === app)?.ready === true;

  // This Mac's own http address works for a Mac app on this Mac only.
  const signIn = (app: string) =>
    f.address.startsWith("https://")
      ? `install ${app} on your Mac or iPhone and sign in to ${f.address}`
      : `install ${app} on this Mac and sign in to ${f.address}. An iPhone, or another Mac, needs an https address first: prism reach tailscale`;

  const undone = cl.steps.find((s) => s.group === "core" && !s.done);
  const prism: AppStatus = undone
    ? { app: "prism", name: "Prism", ready: false, says: `not ready: ${undone.detail ?? undone.id}`, next: `prism setup --from ${undone.id}` }
    : { app: "prism", name: "Prism", ready: true, says: `ready. In the app, enter ${f.address}` };

  return [prism, comms(), omni(), minutes(step("minutes")?.done ? "ready, and its meeting notes reach this server." : "works on its own. Optional: connect it to your vault in Minutes' settings.")];

  function comms(): AppStatus {
    const base = { app: "comms", name: "Comms" } as const;
    const on = step("comms");
    if (ready("comms")) return { ...base, ready: true, says: "ready." };
    if (on?.done) return { ...base, ready: false, says: "messaging works; no Comms app has signed in yet.", next: signIn("Comms") };
    if (/Comms is off/.test(on?.detail ?? "")) {
      return { ...base, ready: false, says: "messaging is off on this server.", next: "prism config set COMMS_ENABLED=true, then connect your messages (or ask Claude Code to \"set up Comms\")" };
    }
    return { ...base, ready: false, says: on?.detail ?? "this server does not report Comms." };
  }

  function omni(): AppStatus {
    const base = { app: "omni", name: "Omni" } as const;
    const agent = "needs a Hermes agent with an AI model";
    if (!f.omniOn) {
      return f.hermes.found
        ? { ...base, ready: false, says: "a Hermes agent is on this Mac, but it is not connected to Prism.", next: "ask Claude Code to \"set up Omni\"" }
        : { ...base, ready: false, says: `${agent}; no Hermes was found on this Mac.`, next: `install Hermes and choose a model (${HERMES_INSTALL}), then ask Claude Code to "set up Omni"` };
    }
    if (!f.hermes.answers) return { ...base, ready: false, says: `${agent}; Omni is on, but Hermes does not answer.`, next: "hermes gateway install (keeps it running), then hermes doctor" };
    if (!ready("omni")) return { ...base, ready: false, says: "the agent answers; no Omni app has signed in yet.", next: signIn("Omni") };
    return { ...base, ready: true, says: "ready." };
  }
}

/** Everything on the server's side works; only signing in from the app is left. */
export const onlyNeedsApp = (a: AppStatus): boolean => !a.ready && /app has signed in yet\.$/.test(a.says);

export async function appsStatus(ctx: Ctx, layout: Layout, port: number): Promise<AppStatus[]> {
  const env = parseEnv(readTextOrNull(layout.envFile) ?? "");
  const checklist = await readChecklist(ctx, layout, port);
  const omniOn = env.OMNI_ENABLED === "true";
  const hermesUrl = (env.OMNI_HERMES_URL || "http://127.0.0.1:8642").replace(/\/+$/, "");
  const answers =
    checklist.ok && omniOn
      ? await ctx
          .fetch(`${hermesUrl}/health`, { signal: AbortSignal.timeout(3000) })
          .then((r) => r.status === 200)
          .catch(() => false)
      : false;
  const found = existsSync(ctx.env.HERMES_HOME || join(ctx.home, ".hermes"));
  return describeApps({ checklist, address: env.APP_ORIGIN || `http://localhost:${port}`, omniOn, hermes: { found, answers } });
}

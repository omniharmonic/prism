/**
 * Omni module configuration (owner-only gateway between the Omni app and Hermes;
 * docs/omni-module.md). Read from the environment AT CALL TIME (not at import) so
 * tests and a restart-free flag flip both see the current value. Everything is
 * off by default: with OMNI_ENABLED unset every /api/omni/* route answers 404.
 */
import { config } from "../config";

const env = (k: string): string | undefined => {
  const v = process.env[k];
  return v === undefined || v === "" ? undefined : v;
};
const int = (k: string, d: number): number => {
  const n = Number(env(k));
  return Number.isFinite(n) && n >= 0 ? n : d;
};

export const omniConfig = {
  /** Master switch. Off → every /api/omni route (hooks included) is a 404. */
  enabled: (): boolean => env("OMNI_ENABLED") === "true",
  /** Hermes API server base URL (the Hermes gateway's `api_server` platform). */
  hermesUrl: (): string => (env("OMNI_HERMES_URL") ?? "http://127.0.0.1:8642").replace(/\/+$/, ""),
  /** NAME of the env var that holds Hermes' API_SERVER_KEY (the key itself never sits in a
   *  file this module reads, and is never logged). Default `OMNI_HERMES_KEY`. */
  hermesKey: (): string | undefined => env(env("OMNI_HERMES_KEY_ENV") ?? "OMNI_HERMES_KEY"),
  /** Shared secret Hermes' `omni-bridge` plugin (and the proactivity sweeps) present on the
   *  loopback-only hook routes. Unset = the hooks are refused. */
  serviceToken: (): string | undefined => env("OMNI_SERVICE_TOKEN"),
  /** `OMNI_MEDIA_ORIGINS`: comma-separated exact origins (`https://host[:port]`) Media Studio output may be
   *  imported from (`omni/media-import.ts`). Unset/empty = the import refuses everything. Read per call. */
  mediaOrigins: (): string[] => {
    const out: string[] = [];
    for (const raw of (env("OMNI_MEDIA_ORIGINS") ?? "").split(",")) {
      const t = raw.trim();
      if (!t) continue;
      try {
        const u = new URL(t);
        if ((u.protocol === "https:" || u.protocol === "http:") && u.origin !== "null" && !out.includes(u.origin)) out.push(u.origin);
      } catch { /* an unparsable entry allows nothing */ }
    }
    return out;
  },
  requestTimeoutMs: (): number => int("OMNI_HERMES_TIMEOUT_MS", 15_000),
  /** A streamed turn is abandoned when Hermes sends nothing (not even a keepalive) this long. */
  streamIdleMs: (): number => int("OMNI_HERMES_STREAM_IDLE_MS", 300_000),
  /** How long a cancel keeps asking Hermes to stop the run (it cannot be stopped until its
   *  agent exists, a few seconds after the run starts). */
  stopRetryMs: (): number => int("OMNI_HERMES_STOP_RETRY_MS", 30_000),
  /** How long the notification for an answer waits for the watch that asked to show it. */
  watchPushHoldMs: (): number => int("OMNI_WATCH_PUSH_HOLD_MS", 20_000),
  /** Hard ceiling for one turn's stream. */
  turnMaxMs: (): number => int("OMNI_TURN_MAX_MS", 60 * 60_000),
  /** Default lifetime of a proposed approval. */
  approvalTtlMs: (): number => int("OMNI_APPROVAL_TTL_MS", 24 * 60 * 60_000),
  /** `OMNI_NUDGE_PUSH=1` turns the nudge push loop back on. Off by default since 2026-10-18: the app
   *  no longer shows nudges and their pushes opened an empty screen. */
  nudgePush: (): boolean => env("OMNI_NUDGE_PUSH") === "1",
  /** Persisted stream events kept per thread (oldest pruned). */
  eventsPerThread: (): number => int("OMNI_EVENTS_PER_THREAD", 2_000),
  /** Concurrent /api/omni/events + thread-stream connections. */
  maxStreams: (): number => int("OMNI_MAX_STREAMS", 16),
  /**
   * Which sender runs an approved email (Benjamin, 2026-10-08: option B).
   * `proton-send` (default) = the agent repo's `scripts/proton_send.py --approved`, which
   * refuses markdown and holds the third-party-recipient guard; `live-actions` = Prism's
   * own Proton SMTP action (behind ACTIONS_EMAIL_ENABLED).
   */
  emailExecutor: (): "proton-send" | "live-actions" => (env("OMNI_EMAIL_EXECUTOR") === "live-actions" ? "live-actions" : "proton-send"),
  /**
   * `OMNI_EXECUTORS=off`: no approved draft is executed, whatever the per-family flags say
   * (`ACTIONS_*_ENABLED`, `OMNI_PROTON_SEND`) — those also serve Prism's own live actions, so
   * this is the switch that turns OMNI's sending off by itself. Approving then answers
   * `executor_disabled` and the draft stays pending.
   */
  /** Unset preserves family flags; set values must be entirely recognized, or all sends fail closed. */
  executorKindAllowed: (kind: string): boolean => {
    const raw = process.env.OMNI_EXECUTOR_KINDS;
    if (raw === undefined) return true;
    const kinds = raw.split(",").map(k => k.trim());
    const known = new Set(["email", "email-reply", "message", "calendar-rsvp", "calendar-invite", "tweet", "wallet-proposal", "action"]);
    return kinds.length > 0 && kinds.every(k => known.has(k)) && kinds.includes(kind);
  },
  executorsOff: (): boolean => (env("OMNI_EXECUTORS") ?? "").toLowerCase() === "off",
  /** `OMNI_COMMAND_APPROVALS=off`: a tool call Hermes paused for approval can never be
   *  approved (so it never runs). On by default. */
  commandApprovalsOff: (): boolean => (env("OMNI_COMMAND_APPROVALS") ?? "").toLowerCase() === "off",
  /** `OMNI_ACTION_APPROVALS=off`: an `action` approval can never be approved (no turn starts). On by default. */
  actionApprovalsOff: (): boolean => (env("OMNI_ACTION_APPROVALS") ?? "").toLowerCase() === "off",
  /** Absolute path to proton_send.py. Unset = approved emails are refused (executor_disabled). */
  protonSendPath: (): string | undefined => env("OMNI_PROTON_SEND"),
  /** Python used to run it (the agent repo's venv on the Mini). */
  protonPython: (): string => env("OMNI_PROTON_PYTHON") ?? "python3",
  protonSendTimeoutMs: (): number => int("OMNI_PROTON_SEND_TIMEOUT_MS", 90_000),
  tweetSendPath: (): string | undefined => env("OMNI_TWEET_SEND"),
  tweetPython: (): string => env("OMNI_TWEET_PYTHON") ?? "python3",
  /**
   * `OMNI_MODEL_ALLOWLIST`: the models the app may choose PER CONVERSATION, comma-separated
   * `provider:model` (the provider is the slug Hermes' `/api/model/options` uses; the model id
   * may itself contain colons, e.g. `ollama:llama4:8b`). Unset/empty = the picker is off. This
   * is the privacy boundary: a tap can never route a conversation to a provider not listed here.
   * The same list bounds the "Default model" setting (`omni/default-model.ts`).
   */
  modelAllowlist: (): Array<{ provider: string; model: string }> => {
    const out: Array<{ provider: string; model: string }> = [];
    for (const raw of (env("OMNI_MODEL_ALLOWLIST") ?? "").split(",")) {
      const t = raw.trim();
      const i = t.indexOf(":");
      if (i <= 0) continue;
      const provider = t.slice(0, i).trim();
      const model = t.slice(i + 1).trim();
      if (!model || provider.length > 80 || model.length > 200) continue;
      if (!out.some((m) => m.provider === provider && m.model === model)) out.push({ provider, model });
    }
    return out;
  },
  /**
   * `OMNI_VISION_MODELS`: which models can read an attached picture, as `provider:model` or `provider:*`,
   * comma-separated. A model not matched cannot be sent attachments (the app says so; Hermes would
   * otherwise drop the picture without a word). Default: `openai-codex:*, anthropic:*`.
   */
  visionModels: (): string[] =>
    (env("OMNI_VISION_MODELS") ?? "openai-codex:*, anthropic:*")
      .split(",")
      .map((s) => s.trim())
      .filter((s) => s.indexOf(":") > 0),
  /**
   * `OMNI_AUTO_ROUTES`: what the "Auto" model choice may route a message to (`omni/auto-model.ts`).
   * Either JSON (`{"local":"lmstudio:local/qwen4-35b-a3b-q4km","frontier":"anthropic:claude-sonnet-5-5"}`)
   * or a comma-separated list of `option=provider:model` (the model id may contain `:`). Options:
   * `local`, `frontier`, `frontier-deep`, `code`; anything else is ignored. Each must ALSO be on
   * `OMNI_MODEL_ALLOWLIST` (and reachable in Hermes) to be offered to the router. Unset = no Auto.
   */
  autoRoutes: (): Array<{ option: string; provider: string; model: string }> => {
    const raw = (env("OMNI_AUTO_ROUTES") ?? "").trim();
    if (!raw) return [];
    let pairs: Array<[string, unknown]> = [];
    if (raw.startsWith("{")) {
      try {
        const o = JSON.parse(raw) as unknown;
        if (o && typeof o === "object" && !Array.isArray(o)) pairs = Object.entries(o as Record<string, unknown>);
      } catch {
        return [];
      }
    } else {
      pairs = raw.split(",").map((p) => {
        const i = p.indexOf("=");
        return i > 0 ? [p.slice(0, i).trim(), p.slice(i + 1).trim()] : ["", ""];
      });
    }
    const out: Array<{ option: string; provider: string; model: string }> = [];
    for (const [option, v] of pairs) {
      if (!["local", "frontier", "frontier-deep", "code"].includes(option) || typeof v !== "string") continue;
      const i = v.indexOf(":");
      if (i <= 0) continue;
      const provider = v.slice(0, i).trim();
      const model = v.slice(i + 1).trim();
      if (!provider || !model || provider.length > 80 || model.length > 200 || provider === "auto") continue;
      if (!out.some((r) => r.option === option)) out.push({ option, provider, model });
    }
    return out;
  },
  /** The decision model's endpoint (LM Studio's `systemone`). Plain http on loopback only; anything else = no router. */
  /**
   * `OMNI_PRIVATE_CHATS`: what Prism does with chats and notes an AI may not see (`omni/left-out.ts`).
   * `off` (default): nothing. `record`: judge after each turn whether private notes were missed, and only
   * write the verdict down. `on`: offer the other model in the app, label chats, keep private ones off
   * the models that may not read them. For `on`, the agent's vault key must follow the model too.
   */
  privateChats: (): "off" | "record" | "on" => {
    const v = (env("OMNI_PRIVATE_CHATS") ?? "").trim().toLowerCase();
    return v === "on" || v === "record" ? v : "off";
  },
  autoRouterUrl: (): string => env("OMNI_AUTO_ROUTER_URL") ?? "http://127.0.0.1:1234/v1/systemone",
  /** The decision model (a `local/` LM Studio name). */
  autoRouterModel: (): string => env("OMNI_AUTO_ROUTER_MODEL") ?? "local/nemotron-decision-8b",
  /** The most an Auto decision may hold a turn up, everything included (history, inventory, the model). */
  autoRouterTimeoutMs: (): number => int("OMNI_AUTO_ROUTER_TIMEOUT_MS", 3_000),
  /** How sure the router must be (0–1) to move an Auto thread OFF the model it is on. */
  autoSwitchThreshold: (): number => {
    const n = Number(env("OMNI_AUTO_SWITCH_P"));
    return Number.isFinite(n) && n > 0 && n <= 1 ? n : 0.75;
  },
  /** From this probability (0–1) that a message is personal, it goes local and the thread stays local. */
  autoPersonalThreshold: (): number => {
    const n = Number(env("OMNI_AUTO_PERSONAL_P"));
    return Number.isFinite(n) && n > 0 && n <= 1 ? n : 0.5;
  },
  /** How long Hermes may take to change its default model (it may look a model up in a remote catalog first). */
  defaultModelTimeoutMs: (): number => int("OMNI_DEFAULT_MODEL_TIMEOUT_MS", 60_000),
  ownerEmail: (): string => config.ownerEmail,
  appOrigin: (): string => config.appOrigin,
};

export const OMNI_API_VERSION = 1;
export const OMNI_MIN_CLIENT = "1.0";

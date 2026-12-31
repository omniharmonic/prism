/**
 * The model picker for ONE Omni conversation (docs/omni-module.md § Models).
 *
 * Hermes' session chat takes `model` + `provider`; `/api/model/options` lists what it can reach.
 * Omni stores the conversation's choice on its own thread row and sends it with every turn, as
 * a session model lock (`require_model_lock`): without the lock Hermes keeps the model it stored
 * on the session at its first turn and ignores the request's. Nothing here writes Hermes'
 * configuration; changing Hermes' default model is `default-model.ts`.
 *
 * `OMNI_MODEL_ALLOWLIST` is the boundary: only listed models are offered, chosen or sent. A
 * listed model Hermes cannot reach right now (provider not signed in, model unknown) is shown
 * as unavailable, with the reason, and cannot be chosen. Hermes' own default is the one
 * exception: every conversation without a choice already runs on it, so it is always offered.
 */
import { modelAllowlist } from "./model-list";
import { omniConfig } from "./config";
import type { HermesModelOptions, ModelChoice } from "./hermes-client";

export type UnavailableReason = "provider_unknown" | "provider_not_signed_in" | "model_not_listed";

export interface ModelMenuEntry {
  provider: string;
  providerName: string;
  model: string;
  /** Hermes reports the provider signed in and the model in its list, or it is Hermes' default. */
  available: boolean;
  /** Why it cannot be chosen; absent when `available`. */
  reason?: UnavailableReason;
  /** Hermes' configured default (what a conversation with no choice uses). */
  isHermesDefault: boolean;
  /** Can read an attached picture (`OMNI_VISION_MODELS`). False = the app refuses to attach on it. */
  vision: boolean;
  /** It can be told how hard to think. */
  reasoning: boolean;
  /** Its provider has a faster, dearer mode for it. */
  fast: boolean;
}

/** Can this model read an attached picture? Decided by `OMNI_VISION_MODELS` (`provider:model` or `provider:*`). */
export function readsImages(choice: ModelChoice): boolean {
  return omniConfig.visionModels().some((v) => {
    const i = v.indexOf(":");
    const model = v.slice(i + 1);
    return v.slice(0, i) === choice.provider && (model === "*" || model === choice.model);
  });
}

/**
 * The model a turn with attachments would run on: the thread's choice while allowlisted, else Hermes'
 * default. Null when Hermes cannot say (then the turn is not refused on this ground).
 */
export async function modelForAttachments(
  thread: { modelChoice: ModelChoice | null } | null,
  hermesOptions: () => Promise<HermesModelOptions>,
): Promise<ModelChoice | null> {
  const chosen = choiceForTurn(thread?.modelChoice);
  if (chosen) return chosen;
  try {
    return (await hermesOptions()).current;
  } catch {
    return null;
  }
}

const same = (a: ModelChoice, b: ModelChoice): boolean => a.provider === b.provider && a.model === b.model;

/** Is this choice on the allowlist (as configured now)? */
export function isAllowed(choice: ModelChoice): boolean {
  return modelAllowlist().some((m) => same(m, choice));
}

/** The choice to send on a turn: the thread's, only while it is still allowlisted. */
export function choiceForTurn(choice: ModelChoice | null | undefined): ModelChoice | null {
  return choice && isAllowed(choice) ? { provider: choice.provider, model: choice.model } : null;
}

/**
 * The model one turn is sent with (null = send none).
 *
 * - The thread's choice, while allowlisted.
 * - No choice now, but an earlier turn was sent with one: Hermes' session is still locked to
 *   that model and Hermes has no "unlock", so "back to the default" is sent as Hermes' current
 *   default. If Hermes cannot say what that is, nothing is sent and the log says the session
 *   stays on its locked model.
 * - No choice ever: nothing is sent.
 */
export async function runtimeForTurn(
  thread: { id: string; modelChoice: ModelChoice | null; modelLocked: boolean } | null,
  hermesOptions: () => Promise<HermesModelOptions>,
): Promise<ModelChoice | null> {
  if (!thread) return null;
  const chosen = choiceForTurn(thread.modelChoice);
  if (chosen || !thread.modelLocked) return chosen;
  try {
    const current = (await hermesOptions()).current;
    if (current) return { provider: current.provider, model: current.model };
    console.warn(`[omni] model: thread ${thread.id} went back to Hermes' default, but Hermes names none; its session stays on the model it was switched to`);
  } catch (e) {
    console.warn(`[omni] model: thread ${thread.id} went back to Hermes' default, but Hermes' model list could not be read (${(e as Error).name}); its session stays on the model it was switched to`);
  }
  return null;
}

/** The model Hermes names in `run.completed.runtime`, when it names both parts. */
export function runtimeOf(runtime: unknown): ModelChoice | null {
  const r = (runtime && typeof runtime === "object" ? runtime : {}) as Record<string, unknown>;
  return typeof r.model === "string" && r.model && typeof r.provider === "string" && r.provider ? { provider: r.provider, model: r.model } : null;
}

/**
 * What Hermes says a finished turn ran on (`run.completed.runtime`), checked against what was
 * asked. A difference is logged: a model switch must never be ignored silently again.
 */
export function reportRuntimeMismatch(threadId: string, asked: ModelChoice | null, runtime: unknown): boolean {
  if (!asked || !runtime || typeof runtime !== "object") return false;
  const r = runtime as Record<string, unknown>;
  const model = typeof r.model === "string" ? r.model : "";
  const provider = typeof r.provider === "string" ? r.provider : "";
  if (!model || (model === asked.model && (!provider || provider === asked.provider))) return false;
  const source = typeof r.route_source === "string" ? r.route_source : "?";
  console.warn(`[omni] model: thread ${threadId} asked for ${asked.provider}:${asked.model}, Hermes ran ${provider || "?"}:${model} (route_source ${source})`);
  return true;
}

/** The allowlist, in its own order, each entry marked available or not against Hermes' inventory. */
export function modelMenu(options: HermesModelOptions): ModelMenuEntry[] {
  return modelAllowlist().map((m) => {
    const p = options.providers.find((x) => x.slug === m.provider);
    const isHermesDefault = !!options.current && same(options.current, m);
    const reason: UnavailableReason | undefined = isHermesDefault
      ? undefined
      : !p
        ? "provider_unknown"
        : !p.authenticated
          ? "provider_not_signed_in"
          : !p.models.includes(m.model)
            ? "model_not_listed"
            : undefined;
    return {
      provider: m.provider,
      providerName: p?.name ?? m.provider,
      model: m.model,
      available: !reason,
      ...(reason ? { reason } : {}),
      isHermesDefault,
      vision: readsImages(m),
      reasoning: p?.abilities?.[m.model]?.reasoning ?? false,
      fast: p?.abilities?.[m.model]?.fast ?? false,
    };
  });
}

let lastReported = "";
/**
 * Say in the server log which allowlisted models cannot be chosen and why, once per change
 * (the app asks for the menu often). An operator who lists a model sees here why it is greyed out.
 */
export function reportUnavailable(menu: ModelMenuEntry[]): void {
  const now = menu.filter((m) => m.reason).map((m) => `${m.provider}:${m.model} (${m.reason})`).join(", ");
  if (now === lastReported) return;
  lastReported = now;
  if (now) console.warn(`[omni] models on OMNI_MODEL_ALLOWLIST that Hermes cannot reach: ${now}`);
  else console.log("[omni] every model on OMNI_MODEL_ALLOWLIST is reachable");
}

/** A request body's `model`: `{provider, model}` strings, or null (= Hermes' default). `undefined` = malformed. */
export function parseChoice(v: unknown): ModelChoice | null | undefined {
  if (v === null) return null;
  if (!v || typeof v !== "object" || Array.isArray(v)) return undefined;
  const o = v as Record<string, unknown>;
  const keys = Object.keys(o);
  if (keys.some((k) => k !== "provider" && k !== "model")) return undefined;
  if (typeof o.provider !== "string" || typeof o.model !== "string") return undefined;
  const provider = o.provider.trim();
  const model = o.model.trim();
  if (!provider || !model || provider.length > 80 || model.length > 200) return undefined;
  return { provider, model };
}

// ── how a model works on an answer ──────────────────────────────────────────

/** How hard a model thinks, in Hermes' own words, least first. Hermes fits a level a model lacks to the nearest it has. */
export const EFFORTS = ["none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra"] as const;
export type Effort = (typeof EFFORTS)[number];
/** A conversation's own settings; null / false = Hermes' own. */
export interface ModelTuning {
  effort: Effort | null;
  fast: boolean;
}
export const isEffort = (v: unknown): v is Effort => typeof v === "string" && (EFFORTS as readonly string[]).includes(v);
/** Hermes' `model_options` for one message; undefined = nothing chosen. */
export function tuningOptions(t: ModelTuning | null | undefined): Record<string, unknown> | undefined {
  if (!t || (!t.effort && !t.fast)) return undefined;
  return { ...(t.effort ? { reasoning: t.effort === "none" ? { enabled: false } : { enabled: true, effort: t.effort } } : {}), ...(t.fast ? { fast: true } : {}) };
}

/** Every model Hermes is signed in to, by provider, each marked offered or not. */
export function modelCatalog(options: HermesModelOptions): Array<{ provider: string; name: string; models: Array<{ model: string; offered: boolean; vision: boolean }> }> {
  return options.providers
    .filter((p) => p.authenticated && p.models.length)
    .map((p) => ({ provider: p.slug, name: p.name, models: [...new Set(p.models)].map((model) => ({ model, offered: isAllowed({ provider: p.slug, model }), vision: readsImages({ provider: p.slug, model }) })) }));
}

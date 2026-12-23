/**
 * Hermes' DEFAULT model, changed from the app's Settings (docs/omni-module.md § Default model).
 *
 * The default is Hermes' own (`model.default` + `model.provider` in its config): Telegram,
 * scheduled jobs, meetings and every conversation without a choice of its own run on it. The
 * change is ONE call to Hermes, `POST /api/model/default`: a route the agent repo's
 * `omni-core-patches` plugin adds to Hermes' API server, which runs what `/model … --global`
 * runs (Hermes validates the model, then writes its configuration once, atomically). Prism
 * never touches Hermes' files. Hermes reads its configuration again for each turn: no restart.
 *
 * A Hermes without the route (the plugin not loaded yet, or stepped aside after a Hermes update)
 * leaves the setting read-only, with the reason.
 *
 * Hermes' word that it worked is not what counts: before and after, Hermes is asked what its
 * default is (`/api/model/options`); a change it does not report is put back and the request fails.
 */
import { omniConfig } from "./config";
import { hermes, HermesError, type ModelChoice } from "./hermes-client";
import { markUnchosenThreadsModelLocked } from "./store";

export type DefaultReadOnlyReason =
  /** This Hermes has no default-model route (old plugin, or the gateway was not restarted after it was deployed). */
  | "hermes_route_missing"
  /** Hermes could not be asked. */
  | "hermes_unreachable";

const PROBE_TTL_MS = 60_000;
let probe: { at: number; exposed: boolean } | null = null;
export function resetDefaultModelProbeForTests(): void {
  probe = null;
}

/** Does this Hermes have the route? Asked at most once a minute; a failed ask is not remembered. */
async function routeExposed(): Promise<boolean | "unreachable"> {
  if (probe && Date.now() - probe.at < PROBE_TTL_MS) return probe.exposed;
  try {
    const exposed = (await hermes.defaultModelRoute()).exposed;
    probe = { at: Date.now(), exposed };
    return exposed;
  } catch {
    return "unreachable";
  }
}

/** May the default be changed from here, and if not, why? (No allowlist = no menu at all; the caller handles that.) */
export async function defaultModelEditable(): Promise<{ editable: true } | { editable: false; reason: DefaultReadOnlyReason }> {
  const exposed = await routeExposed();
  if (exposed === true) return { editable: true };
  return { editable: false, reason: exposed === "unreachable" ? "hermes_unreachable" : "hermes_route_missing" };
}

export type DefaultModelFailure =
  /** Another change is running. */
  | "default_model_busy"
  /** This Hermes has no default-model route. Nothing was changed. */
  | "default_model_off"
  /** Hermes refused the model (unknown to the provider, no credentials, …). Nothing was written. */
  | "hermes_refused"
  /** Hermes could not make the change (its write failed, it timed out, it was unreachable). The old default is in place. */
  | "hermes_failed"
  /** Hermes answered that it changed, but names another default. The old default is in place. */
  | "default_model_not_applied"
  /** The change failed AND the old default could not be put back: Hermes' default is `now`. */
  | "default_model_inconsistent";

export type DefaultModelResult =
  | { ok: true; changed: boolean; before: ModelChoice | null; now: ModelChoice; threadsFollowing: number }
  | { ok: false; error: DefaultModelFailure; detail: string; before: ModelChoice | null; now: ModelChoice | null };

const same = (a: ModelChoice | null | undefined, b: ModelChoice | null | undefined): boolean => !!a && !!b && a.provider === b.provider && a.model === b.model;
const name = (m: ModelChoice | null | undefined): string => (m ? `${m.provider}:${m.model}` : "none");

/** What Hermes says its default is now; `undefined` = it could not be asked. */
async function reported(): Promise<ModelChoice | null | undefined> {
  try {
    return (await hermes.modelOptions()).current;
  } catch {
    return undefined;
  }
}

/** One call's failure, in the setting's words. */
function failureOf(e: unknown): { error: DefaultModelFailure; detail: string; wrote: "no" | "unknown" } {
  if (e instanceof HermesError) {
    if (e.code === "not_found") {
      probe = null;
      return { error: "default_model_off", detail: "The agent on this server cannot change its default model yet: it needs the updated Omni plugin and a restart.", wrote: "no" };
    }
    if (e.code === "conflict" && e.hermesCode === "default_model_busy") return { error: "default_model_busy", detail: "Another change of the default model is running.", wrote: "no" };
    // 409 from the route = Hermes' own pipeline refused the model before anything was written.
    if (e.code === "conflict") return { error: "hermes_refused", detail: e.hermesMessage ? `Hermes refused: ${e.hermesMessage}` : "Hermes refused this model.", wrote: "no" };
    if (e.code === "hermes_rejected" || e.code === "hermes_auth" || e.code === "hermes_not_configured") {
      return { error: "hermes_failed", detail: `Hermes did not accept the request (${e.hermesCode ?? e.code}).`, wrote: "no" };
    }
    if (e.code === "hermes_timeout") return { error: "hermes_failed", detail: "Hermes did not answer in time.", wrote: "unknown" };
    return { error: "hermes_failed", detail: `Hermes could not make the change (${e.hermesCode ?? e.code}).`, wrote: "unknown" };
  }
  return { error: "hermes_failed", detail: "The change could not be sent to Hermes.", wrote: "unknown" };
}

let busy = false;

/**
 * Make `target` Hermes' default. The caller has checked that it is allowlisted and reachable.
 * `by` names who asked, for the log. A failure leaves (or puts back) the old default and says why.
 */
export async function setHermesDefaultModel(target: ModelChoice, by: string): Promise<DefaultModelResult> {
  if (busy) return { ok: false, error: "default_model_busy", detail: "Another change of the default model is running.", before: null, now: null };
  busy = true;
  try {
    const before = (await hermes.modelOptions()).current;
    if (same(before, target)) return { ok: true, changed: false, before, now: target, threadsFollowing: 0 };

    let failure: { error: DefaultModelFailure; detail: string } | null = null;
    /** Could Hermes' default have moved? */
    let mayHaveWritten = true;
    try {
      await hermes.setDefaultModel(target);
    } catch (e) {
      const f = failureOf(e);
      failure = { error: f.error, detail: f.detail };
      mayHaveWritten = f.wrote === "unknown";
    }
    // Only Hermes' own report counts, on success and after an unclear failure alike.
    let now = mayHaveWritten ? await reported() : before;
    if (same(now, target)) {
      // (A call that timed out or broke on the way back, yet took effect, is a change too.)
      const threadsFollowing = markUnchosenThreadsModelLocked();
      console.log(`[omni] default model: ${name(before)} → ${name(target)} by ${by}`);
      return { ok: true, changed: true, before, now: target, threadsFollowing };
    }
    if (!failure) {
      failure = {
        error: "default_model_not_applied",
        detail: now === undefined ? "Hermes could not be asked whether the change took effect." : `Hermes still names ${name(now)} as its default.`,
      };
    }
    // Hermes names something that is neither the old default nor the new one (or cannot say): put the old one back.
    if (mayHaveWritten && before && !same(now, before)) {
      try {
        await hermes.setDefaultModel(before);
      } catch (e) {
        console.error(`[omni] default model: could not put ${name(before)} back: ${failureOf(e).detail}`);
      }
      now = await reported();
    }
    console.warn(`[omni] default model: ${name(before)} → ${name(target)} by ${by} FAILED (${failure.detail}); Hermes' default is ${now === undefined ? "unknown" : name(now)}`);
    if (same(now, before) || (!before && now === null)) return { ok: false, ...failure, before, now: before };
    return {
      ok: false,
      error: "default_model_inconsistent",
      detail: `${failure.detail} Hermes' default is now ${now === undefined ? "unknown" : name(now)}, not ${name(before)}: check Hermes' model settings on the Mini.`,
      before,
      now: now ?? null,
    };
  } finally {
    busy = false;
  }
}

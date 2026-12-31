/**
 * Hermes' model list, without its blind spot.
 *
 * Hermes keeps each account's model list for an hour. The first `GET /api/model/options` after
 * that leaves out the models only the account's own list can confirm (on a ChatGPT sign-in:
 * GPT-6.2 and the like) and refreshes in the background, so the next request, a second or two
 * later, has them again. Prism asks once per message: after a quiet hour the first message could
 * not go to such a model, and the picker greyed it out. Hermes runs a turn on it all the same.
 *
 * So: an allowlisted model that Hermes listed before is kept while Hermes is asked again (never
 * waited for: Auto has about a second in all). Hermes leaves it out of every new answer too →
 * it is really gone, and is no longer offered. A provider that is signed out, or that Hermes does
 * not name, keeps nothing.
 */
import { modelAllowlist } from "./model-list";
import type { HermesModelOptions, ModelChoice } from "./hermes-client";

/** When to ask again after an answer that leaves a model out. Hermes' own refresh takes about a second. */
const RECHECK_MS = [1_500, 4_000, 10_000];
let delays = RECHECK_MS;

const seen = new Set<string>();
const keyOf = (m: ModelChoice): string => `${m.provider}\n${m.model}`;
let recheck: Promise<void> | null = null;

/** Allowlisted models a signed-in provider left out of this answer; what it did list is remembered. */
function leftOut(options: HermesModelOptions): ModelChoice[] {
  return modelAllowlist().filter((m) => {
    const p = options.providers.find((x) => x.slug === m.provider);
    if (p?.authenticated && p.models.includes(m.model)) seen.add(keyOf(m));
    else if (p?.authenticated) return true;
    else seen.delete(keyOf(m));
    return false;
  });
}

/** Hermes' answer plus the models it left out only because its list was old. `ask` reads the list anew. */
export function withKnownModels(options: HermesModelOptions, ask: () => Promise<HermesModelOptions>): HermesModelOptions {
  const missing = leftOut(options);
  if (!missing.length) return options;
  // A model never seen is asked for again too: after a restart nothing is remembered yet.
  recheck ??= askAgain(ask).finally(() => { recheck = null; });
  const keep = missing.filter((m) => seen.has(keyOf(m)));
  if (!keep.length) return options;
  return {
    ...options,
    providers: options.providers.map((p) => ({ ...p, models: [...p.models, ...keep.filter((m) => m.provider === p.slug).map((m) => m.model)] })),
  };
}

async function askAgain(ask: () => Promise<HermesModelOptions>): Promise<void> {
  let missing: ModelChoice[] | null = null;
  for (const ms of delays) {
    await new Promise<void>((r) => { setTimeout(r, ms).unref(); });
    try {
      missing = leftOut(await ask());
    } catch {
      continue; // Hermes did not answer: that says nothing about its models
    }
    if (!missing.length) return;
  }
  for (const m of missing ?? []) {
    if (seen.delete(keyOf(m))) console.warn(`[omni] model: Hermes no longer lists ${m.provider}:${m.model}`);
  }
}

/** Tests: forget everything; optionally ask again sooner. */
export function resetModelInventoryForTests(ms: number[] = RECHECK_MS): void {
  seen.clear();
  recheck = null;
  delays = ms;
}
export const inventorySettledForTests = (): Promise<void> => recheck ?? Promise.resolve();

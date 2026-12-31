/**
 * Which models the app offers (docs/omni-module.md, "Models").
 *
 * The server operator starts the list with `OMNI_MODEL_ALLOWLIST`. The owner changes it in the app,
 * from everything Hermes is signed in to; from then on their list counts, and the variable no longer does.
 * It stays the privacy boundary: a conversation can only ever be sent to a model on this list, and only
 * a person on a signed-in device can change it, never an agent. What a model may READ is a separate
 * choice (`model-access.ts`).
 */
import { db } from "../db";
import { omniConfig } from "./config";
import type { ModelChoice } from "./hermes-client";

db.exec("CREATE TABLE IF NOT EXISTS omni_model_list (owner_email TEXT PRIMARY KEY, models TEXT NOT NULL)");
export const MAX_MODELS = 100;
const same = (a: ModelChoice, b: ModelChoice): boolean => a.provider === b.provider && a.model === b.model;

export function modelAllowlist(): ModelChoice[] {
  const row = db.prepare("SELECT models FROM omni_model_list WHERE owner_email = ?").get(omniConfig.ownerEmail()) as { models: string } | undefined;
  if (!row) return omniConfig.modelAllowlist();
  try {
    return (JSON.parse(row.models) as ModelChoice[]).map((m) => ({ provider: m.provider, model: m.model }));
  } catch {
    return omniConfig.modelAllowlist();
  }
}

/** Offer a model, or stop offering it. False = the list is full. */
export function offerModel(choice: ModelChoice, offered: boolean): boolean {
  const now = modelAllowlist();
  const has = now.some((m) => same(m, choice));
  if (has === offered) return true;
  if (offered && now.length >= MAX_MODELS) return false;
  const next = offered ? [...now, choice] : now.filter((m) => !same(m, choice));
  db.prepare("INSERT INTO omni_model_list (owner_email, models) VALUES (?, ?) ON CONFLICT (owner_email) DO UPDATE SET models = excluded.models").run(omniConfig.ownerEmail(), JSON.stringify(next));
  return true;
}

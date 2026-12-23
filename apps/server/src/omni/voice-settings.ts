/**
 * "Omni voice is powered by…": the owner's one choice of engine and voice for the Omni voice,
 * followed by every device (docs/omni-module.md § Voice engines).
 *
 * Only the owner changes it, from a signed-in session or device (the route requires a human origin).
 * No agent credential reaches the route, and nothing here is offered as a tool: Omni cannot change
 * its own voice. A stored choice that is no longer configured (engine removed, voice renamed) is
 * ignored, not deleted: the default applies until the owner picks again or the engine returns.
 */
import { db } from "../db";
import { voiceEngineList } from "./voice-synthesis";

db.exec(`
CREATE TABLE IF NOT EXISTS omni_voice_settings (
 owner_email TEXT PRIMARY KEY, engine_id TEXT NOT NULL, voice_id TEXT NOT NULL, updated_at INTEGER NOT NULL
);`);

export interface VoiceChoice { engineID: string; voiceID: string }
/** One step of the fallback chain. `apple` is the device's own voice and always the last step. */
export type VoiceChainStep = { kind: "engine"; engineID: string; voiceID: string } | { kind: "apple" };
export interface OmniVoiceSetting {
  /** What speaks now: the owner's choice while it is configured, else the first configured engine. Null with no engines. */
  engineID: string | null;
  voiceID: string | null;
  /** True when the owner chose it; false when it is the default. */
  chosen: boolean;
  updatedAt: string | null;
  /** In order: the choice, every other engine in configured order (its default voice), then Apple on the device. */
  chain: VoiceChainStep[];
}

export function omniVoiceSetting(owner: string): OmniVoiceSetting {
  const engines = voiceEngineList();
  const row = db.prepare("SELECT engine_id, voice_id, updated_at FROM omni_voice_settings WHERE owner_email = ?").get(owner) as { engine_id: string; voice_id: string; updated_at: number } | undefined;
  const stored = row ? engines.find(e => e.id === row.engine_id && e.voices.some(v => v.id === row.voice_id)) : undefined;
  const first = stored ?? engines[0];
  const voiceID = stored ? row!.voice_id : first?.defaultVoiceID ?? null;
  const chain: VoiceChainStep[] = [];
  if (first && voiceID) chain.push({ kind: "engine", engineID: first.id, voiceID });
  for (const engine of engines) if (engine.id !== first?.id) chain.push({ kind: "engine", engineID: engine.id, voiceID: engine.defaultVoiceID });
  chain.push({ kind: "apple" });
  return { engineID: first?.id ?? null, voiceID, chosen: !!stored, updatedAt: stored ? new Date(row!.updated_at).toISOString() : null, chain };
}

/** Store the choice (null = back to the default). False when the engine or voice is not configured. */
export function setOmniVoiceSetting(owner: string, choice: VoiceChoice | null, now = Date.now()): boolean {
  if (choice === null) { db.prepare("DELETE FROM omni_voice_settings WHERE owner_email = ?").run(owner); return true; }
  const engine = voiceEngineList().find(e => e.id === choice.engineID);
  if (!engine || !engine.voices.some(v => v.id === choice.voiceID)) return false;
  db.prepare("INSERT INTO omni_voice_settings(owner_email, engine_id, voice_id, updated_at) VALUES(?,?,?,?) ON CONFLICT(owner_email) DO UPDATE SET engine_id=excluded.engine_id, voice_id=excluded.voice_id, updated_at=excluded.updated_at")
    .run(owner, choice.engineID, choice.voiceID, now);
  return true;
}

/** A request body: `{engineID, voiceID}` strings, or `{engineID: null}` for the default. `undefined` = malformed. */
export function parseVoiceChoice(v: unknown): VoiceChoice | null | undefined {
  if (!v || typeof v !== "object" || Array.isArray(v)) return undefined;
  const o = v as Record<string, unknown>;
  if (Object.keys(o).some(k => k !== "engineID" && k !== "voiceID")) return undefined;
  if (o.engineID === null) return o.voiceID === undefined || o.voiceID === null ? null : undefined;
  if (typeof o.engineID !== "string" || typeof o.voiceID !== "string" || !o.engineID || !o.voiceID || o.engineID.length > 40 || o.voiceID.length > 64) return undefined;
  return { engineID: o.engineID, voiceID: o.voiceID };
}
export function resetVoiceSettingsForTests(): void { db.exec("DELETE FROM omni_voice_settings;"); }

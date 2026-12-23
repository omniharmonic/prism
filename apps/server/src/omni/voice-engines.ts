/**
 * The voice engines this server offers, declared by the operator (docs/omni-module.md § Voice engines).
 *
 * Engines come ONLY from server configuration, never from a request:
 *  - `OMNI_VOICE_ENGINES_FILE`: absolute path to a JSON file holding the list, or
 *  - `OMNI_VOICE_ENGINES`: the same JSON inline.
 * With neither set the list is today's setup: the Studio's OpenAI-style speech service
 * (`omni-voice`, located by `OMNI_TTS_OMNI_VOICE_URL`) and the Kokoro worker on this server
 * (`kokoro-local`). The ORDER of the list is the fallback order.
 *
 * Two kinds, both local:
 *  - `openai-speech`: any model served as `POST <base>/v1/audio/speech`. The base URL must be https on
 *    a tailnet host (`*.ts.net`) or http on loopback, so speech text cannot be sent to a cloud service.
 *    A token is named by the env var that holds it (`tokenEnv`); the value never sits in this file.
 *  - `kokoro-worker`: the isolated Kokoro process (`OMNI_TTS_KOKORO_EXECUTABLE` / `_CACHE`).
 *
 * A malformed list is refused whole (logged once) and the default list is used: a typo can never
 * leave the app with no voice.
 */
import { readFileSync } from "node:fs";
import { isAbsolute } from "node:path";

export type EngineLocation = "server" | "studio";
export interface EngineVoice { id: string; name: string; language: string }
interface EngineBase {
  id: string;
  name: string;
  /** Where the speech is made, as the app says it: this paired server, or the Mac Studio. */
  location: EngineLocation;
  voices: EngineVoice[];
  defaultVoiceID: string;
  /** Longest passage one request may carry (UTF-16 units). */
  maxCharacters: number;
  /** The app packs later passages up to this many characters (≤ maxCharacters). */
  packChars: number;
  /** When set, the app speaks long sentences as clause chunks of about this size. */
  clauseChars: number | null;
}
export interface OpenAISpeechEngine extends EngineBase {
  kind: "openai-speech";
  /** Literal base URL, or … */
  url?: string;
  /** … the NAME of the env var that holds it. */
  urlEnv?: string;
  /** NAME of the env var that holds the bearer token (optional). */
  tokenEnv?: string;
  /** Sent as `model` when set; omitted otherwise (a single-model service needs none). */
  model?: string;
  /** Buffered audio format. */
  format: "mp3" | "wav";
  /** The service can stream raw mono s16le PCM (`response_format: "pcm", stream: true`). */
  streams: boolean;
  sampleRate: number;
  maxAudioBytes: number;
}
export interface KokoroWorkerEngine extends EngineBase { kind: "kokoro-worker" }
export type VoiceEngineConfig = OpenAISpeechEngine | KokoroWorkerEngine;

const KOKORO_VOICE: EngineVoice = { id: "af_heart", name: "Heart", language: "en-US" };
/** Today's setup. Deploying this code with nothing configured changes nothing but the removal of the cloud voice. */
export const DEFAULT_VOICE_ENGINES: readonly VoiceEngineConfig[] = Object.freeze([
  Object.freeze({
    id: "omni-voice", kind: "openai-speech", name: "Orpheus", location: "studio",
    urlEnv: "OMNI_TTS_OMNI_VOICE_URL", tokenEnv: "OMNI_TTS_OMNI_VOICE_TOKEN",
    voices: [{ id: "tara", name: "Tara", language: "en-US" }], defaultVoiceID: "tara",
    format: "mp3", streams: true, sampleRate: 24_000,
    maxCharacters: 300, maxAudioBytes: 1_048_576, packChars: 120, clauseChars: 60,
  } satisfies OpenAISpeechEngine),
  Object.freeze({
    id: "kokoro-local", kind: "kokoro-worker", name: "Kokoro", location: "server",
    voices: [KOKORO_VOICE], defaultVoiceID: KOKORO_VOICE.id,
    maxCharacters: 160, packChars: 160, clauseChars: null,
  } satisfies KokoroWorkerEngine),
]);

const ID = /^[a-z0-9][a-z0-9-]{0,39}$/;
const ENV_NAME = /^[A-Z][A-Z0-9_]{2,63}$/;
const VOICE_ID = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;
const str = (v: unknown, max: number): string | null => (typeof v === "string" && v.trim() && v.length <= max ? v.trim() : null);
const int = (v: unknown, lo: number, hi: number): number | null => (typeof v === "number" && Number.isInteger(v) && v >= lo && v <= hi ? v : null);

function parseVoices(v: unknown): EngineVoice[] | null {
  if (!Array.isArray(v) || !v.length || v.length > 32) return null;
  const out: EngineVoice[] = [];
  for (const raw of v) {
    if (!raw || typeof raw !== "object") return null;
    const o = raw as Record<string, unknown>;
    const id = str(o.id, 64), name = str(o.name ?? o.id, 60), language = str(o.language ?? "en-US", 20);
    if (!id || !VOICE_ID.test(id) || !name || !language || out.some(x => x.id === id)) return null;
    out.push({ id, name, language });
  }
  return out;
}

/** One entry, or a string saying what is wrong with it. */
function parseEngine(raw: unknown): VoiceEngineConfig | string {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return "an engine must be an object";
  const o = raw as Record<string, unknown>;
  const id = str(o.id, 40);
  if (!id || !ID.test(id)) return "id must be lower-case letters, digits and dashes";
  const name = str(o.name, 40);
  if (!name) return `${id}: name is required`;
  if (o.kind === "kokoro-worker") {
    return { id, kind: "kokoro-worker", name, location: "server", voices: [KOKORO_VOICE], defaultVoiceID: KOKORO_VOICE.id, maxCharacters: 160, packChars: 160, clauseChars: null };
  }
  if (o.kind !== "openai-speech") return `${id}: kind must be "openai-speech" or "kokoro-worker"`;
  const location = o.location === "server" || o.location === "studio" ? o.location : null;
  if (!location) return `${id}: location must be "server" or "studio"`;
  const voices = parseVoices(o.voices);
  if (!voices) return `${id}: voices must be 1 to 32 entries of {id, name, language}`;
  const defaultVoiceID = o.defaultVoice === undefined ? voices[0]!.id : str(o.defaultVoice, 64);
  if (!defaultVoiceID || !voices.some(v => v.id === defaultVoiceID)) return `${id}: defaultVoice must be one of its voices`;
  const url = o.url === undefined ? undefined : str(o.url, 300) ?? "";
  const urlEnv = o.urlEnv === undefined ? undefined : str(o.urlEnv, 64) ?? "";
  if ((url === undefined) === (urlEnv === undefined)) return `${id}: give exactly one of url or urlEnv`;
  if (url !== undefined && !url) return `${id}: url is empty`;
  if (urlEnv !== undefined && !ENV_NAME.test(urlEnv)) return `${id}: urlEnv must be the NAME of an environment variable`;
  const tokenEnv = o.tokenEnv === undefined ? undefined : str(o.tokenEnv, 64) ?? "";
  if (tokenEnv !== undefined && !ENV_NAME.test(tokenEnv)) return `${id}: tokenEnv must be the NAME of an environment variable (never the token)`;
  if ("token" in o || "apiKey" in o || "api_key" in o) return `${id}: a token is given by tokenEnv (the name of an environment variable), never in this file`;
  const model = o.model === undefined ? undefined : str(o.model, 120);
  if (model === null) return `${id}: model must be a short string`;
  const format = o.format === undefined ? "mp3" : o.format === "mp3" || o.format === "wav" ? o.format : null;
  if (!format) return `${id}: format must be "mp3" or "wav"`;
  if (o.streams !== undefined && typeof o.streams !== "boolean") return `${id}: streams must be true or false`;
  const sampleRate = o.sampleRate === undefined ? 24_000 : int(o.sampleRate, 8_000, 48_000);
  if (!sampleRate) return `${id}: sampleRate must be 8000 to 48000`;
  const maxCharacters = o.maxCharacters === undefined ? 300 : int(o.maxCharacters, 20, 4000);
  if (!maxCharacters) return `${id}: maxCharacters must be 20 to 4000`;
  const maxAudioBytes = o.maxAudioBytes === undefined ? (format === "mp3" ? 1_048_576 : 4 * 1_048_576) : int(o.maxAudioBytes, 1024, 10 * 1_048_576);
  if (!maxAudioBytes) return `${id}: maxAudioBytes must be 1024 to 10485760`;
  const packChars = o.packChars === undefined ? maxCharacters : int(o.packChars, 20, maxCharacters);
  if (!packChars) return `${id}: packChars must be 20 to maxCharacters`;
  const clauseChars = o.clauseChars === undefined || o.clauseChars === null ? null : int(o.clauseChars, 20, maxCharacters);
  if (o.clauseChars !== undefined && o.clauseChars !== null && !clauseChars) return `${id}: clauseChars must be 20 to maxCharacters`;
  return {
    id, kind: "openai-speech", name, location, voices, defaultVoiceID,
    ...(url !== undefined ? { url } : {}), ...(urlEnv !== undefined ? { urlEnv } : {}), ...(tokenEnv !== undefined ? { tokenEnv } : {}),
    ...(model ? { model } : {}), format, streams: o.streams === true, sampleRate, maxCharacters, maxAudioBytes, packChars, clauseChars,
  };
}

/** The list in `text`, or a string saying why it is refused. */
export function parseVoiceEngines(text: string): VoiceEngineConfig[] | string {
  let value: unknown;
  try { value = JSON.parse(text); } catch { return "not valid JSON"; }
  if (!Array.isArray(value) || !value.length || value.length > 8) return "expected a list of 1 to 8 engines";
  const out: VoiceEngineConfig[] = [];
  for (const raw of value) {
    const engine = parseEngine(raw);
    if (typeof engine === "string") return engine;
    if (out.some(e => e.id === engine.id)) return `${engine.id}: listed twice`;
    if (engine.kind === "kokoro-worker" && out.some(e => e.kind === "kokoro-worker")) return "only one kokoro-worker engine can be listed";
    out.push(engine);
  }
  return out;
}

export interface VoiceEngineSet { engines: readonly VoiceEngineConfig[]; source: "default" | "env" | "file"; error: string | null }
let cached: { key: string; value: VoiceEngineSet } | null = null;
/** The configured engines. Read again only when the two variables change (a file edit needs a restart). */
export function voiceEngineSet(): VoiceEngineSet {
  const file = process.env.OMNI_VOICE_ENGINES_FILE || "";
  const inline = process.env.OMNI_VOICE_ENGINES || "";
  const key = file + "\n" + inline;
  if (cached?.key === key) return cached.value;
  let value: VoiceEngineSet = { engines: DEFAULT_VOICE_ENGINES, source: "default", error: null };
  if (file || inline) {
    const source = file ? "file" : "env";
    let text: string | null = inline;
    let problem: string | null = null;
    if (file) {
      if (!isAbsolute(file)) { text = null; problem = "OMNI_VOICE_ENGINES_FILE must be an absolute path"; }
      else { try { text = readFileSync(file, "utf8"); } catch { text = null; problem = "OMNI_VOICE_ENGINES_FILE could not be read"; } }
    }
    const parsed = text === null ? problem! : parseVoiceEngines(text);
    if (typeof parsed === "string") {
      // The message names fields only; it never echoes values (a URL or a mistaken token).
      console.warn(`[omni] voice engines: the configured list is refused (${parsed}); using the default engines`);
      value = { engines: DEFAULT_VOICE_ENGINES, source: "default", error: parsed };
    } else value = { engines: Object.freeze(parsed), source, error: null };
  }
  cached = { key, value };
  return value;
}
export function resetVoiceEngineSetForTests(): void { cached = null; }

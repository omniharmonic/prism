/**
 * Bounded, swappable voice engines (docs/omni-module.md § Voice engines). The engines are declared in
 * server configuration (`voice-engines.ts`); which one powers "Omni voice" is the owner's setting
 * (`voice-settings.ts`). No retained text/audio, public cache or agent dispatch. Local engines only:
 * there is no cloud adapter.
 */
import { KokoroWorker, KokoroWorkerError } from "./kokoro-worker";
import { createOmniVoiceProvider, OMNI_VOICE_STREAM, streamByteLimit } from "./omni-voice-provider";
import { voiceEngineSet, type KokoroWorkerEngine, type OpenAISpeechEngine, type VoiceEngineConfig } from "./voice-engines";
import { VoiceError } from "./voice-error";
import { existsSync } from "node:fs";

export const VOICE_LIMITS = { characters: 4000, audioBytes: 10 * 1024 * 1024, timeoutMs: 30_000, concurrency: 3, perCredential: 2 } as const;
export const VOICE_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export interface VoiceRequest { sessionID: string; requestID: string; providerID: string; voiceID: string; text: string }
export interface VoiceProviderDescriptor {
  readonly id: string;
  readonly name: string;
  /** Always false for a shipped engine (kept in the catalog for older app builds). */
  readonly cloud: boolean;
  readonly disclosure: string;
  readonly defaultVoiceID: string;
  readonly voices: readonly { readonly id: string; readonly name: string; readonly language: string }[];
  readonly maxCharacters: number;
  readonly maxAudioBytes: number;
  readonly contentType: "audio/mpeg" | "audio/wav";
  /** Where the speech is made. Default `server`. */
  readonly location?: "server" | "studio";
  /** Offers streamed PCM. Default: whether the provider has `synthesizeStream`. */
  readonly streams?: boolean;
  /** Sample rate of the streamed PCM (mono s16le). Default 24000. */
  readonly sampleRate?: number;
  /** Most bytes one stream may carry. Default: 36 s at `sampleRate`. */
  readonly maxStreamBytes?: number;
  /** The app packs later passages up to this many characters. Default `maxCharacters`. */
  readonly packChars?: number;
  /** The app speaks long sentences as clause chunks of about this size. Default: no chunking. */
  readonly clauseChars?: number | null;
}
/** Why an engine cannot be used right now. A fixed word, never a provider's own message. */
export type VoiceUnavailableReason = "not_configured" | "not_installed" | "starting" | "unreachable" | "timeout" | "unauthorized" | "failed";
export interface VoiceHealth { available: boolean; reason?: VoiceUnavailableReason; checkedAt: number | null }
/** Raw audio chunks from a provider. `first` is the first non-empty chunk; `next()` yields the rest, then null. */
export interface VoiceAudioStream { readonly first: Uint8Array; next(): Promise<Uint8Array | null>; cancel(): void }
export interface VoiceProvider {
  readonly descriptor: VoiceProviderDescriptor;
  /** Asked before every synthesis: cheap, and never a reason to delay a reply. */
  available(): Promise<boolean>;
  /** The honest check for the catalog and the health surface (may make a tiny real synthesis). Default: `available()`. */
  health?(): Promise<VoiceHealth>;
  /** The last known health without checking anything; null when never checked. */
  peekHealth?(): VoiceHealth | null;
  synthesize(request: VoiceRequest, signal: AbortSignal): Promise<Uint8Array>;
  /** Optional streamed synthesis; rejects voice_stream_unsupported so callers can fall back to synthesize. */
  synthesizeStream?(request: VoiceRequest, signal: AbortSignal): Promise<VoiceAudioStream>;
}
export { VoiceError };

// ── engines from configuration ──────────────────────────────────────────────

const LOCATION_WORDS = { server: "your paired server", studio: "your Mac Studio" } as const;
const disclosure = (location: "server" | "studio"): string => `Response text is synthesized on ${LOCATION_WORDS[location]}.`;

// One isolated Kokoro process for the whole server. Unconfigured installs spawn nothing.
const kokoroWorker = new KokoroWorker();
function kokoroProvider(engine: KokoroWorkerEngine): VoiceProvider {
  const installed = (): boolean => {
    const executable = process.env.OMNI_TTS_KOKORO_EXECUTABLE, cache = process.env.OMNI_TTS_KOKORO_CACHE;
    return !!executable && !!cache && existsSync(executable) && existsSync(cache);
  };
  const health = async (): Promise<VoiceHealth> => {
    if (!process.env.OMNI_TTS_KOKORO_EXECUTABLE || !process.env.OMNI_TTS_KOKORO_CACHE) return { available: false, reason: "not_configured", checkedAt: Date.now() };
    if (!installed()) return { available: false, reason: "not_installed", checkedAt: Date.now() };
    // Ready means the process loaded its model and said so; asking also starts a stopped worker.
    return (await kokoroWorker.available()) ? { available: true, checkedAt: Date.now() } : { available: false, reason: "starting", checkedAt: Date.now() };
  };
  return {
    descriptor: Object.freeze({
      id: engine.id, name: engine.name, cloud: false, location: engine.location, disclosure: disclosure(engine.location),
      defaultVoiceID: engine.defaultVoiceID, voices: Object.freeze(engine.voices.map(v => Object.freeze({ ...v }))),
      maxCharacters: engine.maxCharacters, maxAudioBytes: 1_440_044, contentType: "audio/wav" as const,
      streams: false, packChars: engine.packChars, clauseChars: engine.clauseChars,
    }),
    available: () => kokoroWorker.available(),
    health,
    async synthesize(request, signal) {
      try { return await kokoroWorker.synthesize(request.text, signal); }
      catch (error) {
        if (error instanceof KokoroWorkerError) throw new VoiceError(error.code === "busy" ? "voice_busy" : error.code === "aborted" ? "voice_cancelled" : error.code === "unavailable" ? "voice_unavailable" : "voice_failed", error.code === "busy" ? 429 : error.code === "aborted" ? 409 : error.status);
        throw new VoiceError("voice_failed", 502);
      }
    },
  };
}
// Warm a configured local model independently of the first reply. No model
// fetching is allowed in this worker; unconfigured installs spawn nothing.
void kokoroWorker.available().catch(() => {});

function openAISpeechProvider(engine: OpenAISpeechEngine): VoiceProvider {
  const descriptor: VoiceProviderDescriptor = Object.freeze({
    id: engine.id, name: engine.name, cloud: false, location: engine.location, disclosure: disclosure(engine.location),
    defaultVoiceID: engine.defaultVoiceID, voices: Object.freeze(engine.voices.map(v => Object.freeze({ ...v }))),
    maxCharacters: engine.maxCharacters, maxAudioBytes: engine.maxAudioBytes,
    contentType: engine.format === "wav" ? "audio/wav" as const : "audio/mpeg" as const,
    streams: engine.streams, sampleRate: engine.sampleRate, maxStreamBytes: streamByteLimit(engine.sampleRate),
    packChars: engine.packChars, clauseChars: engine.clauseChars,
  });
  // The URL and token are read per call, so a configuration change never depends on import order.
  let instance: { key: string; provider: VoiceProvider } | null = null;
  const current = (): VoiceProvider => {
    const url = engine.url ?? (engine.urlEnv ? process.env[engine.urlEnv] : undefined) ?? "";
    const token = (engine.tokenEnv ? process.env[engine.tokenEnv] : undefined) || undefined;
    const key = url + "\n" + (token ?? "");
    if (instance?.key !== key) instance = { key, provider: createOmniVoiceProvider({ url, token, descriptor, model: engine.model, health: "synthesis", streams: engine.streams }) };
    return instance.provider;
  };
  return {
    descriptor,
    available: () => current().available(),
    health: () => current().health!(),
    peekHealth: () => current().peekHealth!(),
    synthesize: (request, signal) => current().synthesize(request, signal),
    ...(engine.streams ? { synthesizeStream: (request: VoiceRequest, signal: AbortSignal) => current().synthesizeStream!(request, signal) } : {}),
  };
}
const providerFor = (engine: VoiceEngineConfig): VoiceProvider => engine.kind === "kokoro-worker" ? kokoroProvider(engine) : openAISpeechProvider(engine);

let configured: { engines: readonly VoiceEngineConfig[]; registry: Map<string, VoiceProvider> } | null = null;
let overridden: Map<string, VoiceProvider> | null = null;
/** The engines in fallback order. Built from configuration; rebuilt only when the configured list changes. */
function registry(): Map<string, VoiceProvider> {
  if (overridden) return overridden;
  const { engines } = voiceEngineSet();
  if (configured?.engines !== engines) configured = { engines, registry: providerRegistry(engines.map(providerFor)) };
  return configured.registry;
}
/** The descriptor an injected test provider gets when it brings none. Not a shipped engine. */
export const FIXTURE_VOICE_DESCRIPTOR: VoiceProviderDescriptor = Object.freeze({
  id: "fixture-engine", name: "Fixture engine", cloud: false, disclosure: "Synthetic fixture only.",
  defaultVoiceID: "fixture-voice", voices: Object.freeze([{ id: "fixture-voice", name: "Fixture", language: "en-US" }]),
  maxCharacters: VOICE_LIMITS.characters, maxAudioBytes: VOICE_LIMITS.audioBytes, contentType: "audio/mpeg",
});
export function setVoiceProviderForTests(value: (Omit<VoiceProvider, "descriptor"> & { id: string; descriptor?: VoiceProviderDescriptor }) | null): void {
  if (value && value.id !== FIXTURE_VOICE_DESCRIPTOR.id && !value.descriptor) throw new Error("test provider descriptor required");
  setVoiceProvidersForTests(value ? [{ ...value, descriptor: value.descriptor ?? FIXTURE_VOICE_DESCRIPTOR }] : null);
}
export function setVoiceProvidersForTests(values: readonly VoiceProvider[] | null): void {
  overridden = values ? providerRegistry(values) : null;
}
function providerRegistry(list: readonly VoiceProvider[]): Map<string, VoiceProvider> {
  if (new Set(list.map(value => value.descriptor.id)).size !== list.length) throw new Error("duplicate voice provider");
  for (const { descriptor } of list) {
    if (!descriptor.voices.some(voice => voice.id === descriptor.defaultVoiceID) ||
      !Number.isInteger(descriptor.maxCharacters) || descriptor.maxCharacters <= 0 || descriptor.maxCharacters > VOICE_LIMITS.characters ||
      !Number.isInteger(descriptor.maxAudioBytes) || descriptor.maxAudioBytes <= 0 || descriptor.maxAudioBytes > VOICE_LIMITS.audioBytes) throw new Error("invalid voice provider descriptor");
  }
  return new Map(list.map(provider => [provider.descriptor.id, provider]));
}
export function voiceProviderDescriptor(id: string): VoiceProviderDescriptor | undefined { return registry().get(id)?.descriptor; }
/** Every engine's id and voices, in fallback order (for the Omni voice setting). */
export function voiceEngineList(): VoiceProviderDescriptor[] { return [...registry().values()].map(p => p.descriptor); }
export function validVoiceRequest(input: Record<string, unknown> | null): input is Record<string, unknown> & VoiceRequest {
  if (!input || Object.keys(input).sort().join(",") !== "providerID,requestID,sessionID,text,voiceID" ||
    typeof input.sessionID !== "string" || !VOICE_UUID.test(input.sessionID) || typeof input.requestID !== "string" || !VOICE_UUID.test(input.requestID) ||
    typeof input.providerID !== "string" || typeof input.voiceID !== "string" || typeof input.text !== "string" || !input.text.trim()) return false;
  const descriptor = voiceProviderDescriptor(input.providerID);
  return !!descriptor && descriptor.voices.some(voice => voice.id === input.voiceID) && input.text.length <= descriptor.maxCharacters;
}
/** What the app needs to use one engine, with no per-engine code of its own. */
export interface VoiceCatalogEntry {
  id: string; name: string; location: "server" | "studio"; cloud: boolean; disclosure: string;
  defaultVoiceID: string; voices: readonly { id: string; name: string; language: string }[];
  maxCharacters: number; maxAudioBytes: number; contentType: "audio/mpeg" | "audio/wav";
  streams: boolean; sampleRate: number; maxStreamBytes: number; packChars: number; clauseChars: number | null;
  available: boolean; reason?: VoiceUnavailableReason;
}
function catalogEntry(provider: VoiceProvider, health: VoiceHealth): VoiceCatalogEntry {
  const d = provider.descriptor;
  const sampleRate = d.sampleRate ?? OMNI_VOICE_STREAM.sampleRate;
  return {
    id: d.id, name: d.name, location: d.location ?? "server", cloud: d.cloud, disclosure: d.disclosure,
    defaultVoiceID: d.defaultVoiceID, voices: d.voices, maxCharacters: d.maxCharacters, maxAudioBytes: d.maxAudioBytes, contentType: d.contentType,
    streams: d.streams ?? !!provider.synthesizeStream, sampleRate, maxStreamBytes: d.maxStreamBytes ?? streamByteLimit(sampleRate),
    packChars: Math.min(d.packChars ?? d.maxCharacters, d.maxCharacters), clauseChars: d.clauseChars ?? null,
    available: health.available, ...(health.available ? {} : { reason: health.reason ?? "failed" }),
  };
}
async function healthOf(provider: VoiceProvider): Promise<VoiceHealth> {
  try {
    if (provider.health) return await provider.health();
    return (await provider.available()) ? { available: true, checkedAt: Date.now() } : { available: false, reason: "failed", checkedAt: Date.now() };
  } catch { return { available: false, reason: "failed", checkedAt: Date.now() }; }
}
/** The engine catalog, each engine checked (the check is cached by the engine). */
export async function voiceProviders(): Promise<{ providers: VoiceCatalogEntry[] }> {
  return { providers: await Promise.all([...registry().values()].map(async provider => catalogEntry(provider, await healthOf(provider)))) };
}
export interface VoiceEngineHealth { id: string; name: string; location: "server" | "studio"; available: boolean; reason?: VoiceUnavailableReason; checkedAt: string | null }
/**
 * Engine health for the health surfaces. `check: true` runs each engine's own (cached) check;
 * `false` reports only what is already known, so a frequently polled route never causes a synthesis.
 */
export async function voiceEngineHealth(check: boolean): Promise<{ engines: VoiceEngineHealth[]; configError: string | null }> {
  const engines = await Promise.all([...registry().values()].map(async (provider): Promise<VoiceEngineHealth> => {
    const health = check ? await healthOf(provider) : provider.peekHealth ? provider.peekHealth() : await healthOf(provider);
    const d = provider.descriptor;
    const known = health ?? { available: false, checkedAt: null };
    return {
      id: d.id, name: d.name, location: d.location ?? "server", available: known.available,
      ...(known.available || !health ? {} : { reason: health.reason ?? "failed" }),
      checkedAt: known.checkedAt === null ? null : new Date(known.checkedAt).toISOString(),
    };
  }));
  return { engines, configError: overridden ? null : voiceEngineSet().error };
}
const providers = { get: (id: string): VoiceProvider | undefined => registry().get(id) };
interface Active { sessionID: string; requestID: string; controller: AbortController }
// Per credential: the playing request plus one rendering ahead.
const active = new Map<string, Active[]>();
const activeTotal = () => { let n = 0; for (const list of active.values()) n += list.length; return n; };
// Cancellation arriving before POST is processed must also invalidate that exact request.
const cancelled = new Map<string, number>();
function key(scope: string, sessionID: string, requestID: string) { return `${scope}:${sessionID}:${requestID}`; }
function pruneCancelled() { for (const [k, expiry] of cancelled) if (expiry <= Date.now()) cancelled.delete(k); }
export function cancelVoice(scope: string, sessionID: string, requestID: string): void {
  pruneCancelled();
  if (cancelled.size >= 1024) cancelled.delete(cancelled.keys().next().value!);
  cancelled.set(key(scope, sessionID, requestID), Date.now() + 60_000);
  for (const entry of active.get(scope) ?? []) if (entry.sessionID === sessionID && entry.requestID === requestID) entry.controller.abort();
}
export interface VoiceOutcomeMetadata {
  kind: "success" | "rejected" | "cancelled" | "timeout" | "unavailable" | "failed";
  stage: "validation" | "admission" | "availability" | "synthesis" | "delivery";
  status: number;
  elapsedMs: number;
  bytes: number;
  provider: string;
  /** Present only on events from the streamed path. */
  mode?: "stream" | "stream_fallback";
  firstByteMs?: number;
}
export type VoiceStreamOutcome = { mode: "stream" | "stream_fallback"; firstByteMs?: number };
const defaultOutcomeSink = (value: VoiceOutcomeMetadata) => console.log(JSON.stringify({ event: "omni_voice_synthesis", ...value }));
let outcomeSink = defaultOutcomeSink;
export function setVoiceOutcomeSinkForTests(sink: ((value: VoiceOutcomeMetadata) => void) | null): void { outcomeSink = sink ?? defaultOutcomeSink; }
/** Only registered code-owned IDs enter diagnostics; never arbitrary request input. */
export function recordVoiceOutcome(providerID: unknown, stage: VoiceOutcomeMetadata["stage"], status: number, startedAt: number, bytes = 0, stream?: VoiceStreamOutcome): void {
  const provider = typeof providerID === "string" ? providers.get(providerID)?.descriptor.id ?? "unregistered" : "unregistered";
  const kind: VoiceOutcomeMetadata["kind"] = status === 200 ? "success" : status === 409 ? "cancelled" : status === 504 ? "timeout" : status === 503 ? "unavailable" : status < 500 ? "rejected" : "failed";
  const event: VoiceOutcomeMetadata = { kind, stage, status, elapsedMs: Math.max(0, Math.round(performance.now() - startedAt)), bytes, provider };
  // Stream keys are added only for streamed-path events, so buffered events keep exactly six keys.
  if (stream) {
    event.mode = stream.mode;
    if (stream.firstByteMs !== undefined) event.firstByteMs = Math.max(0, Math.round(stream.firstByteMs));
  }
  // Logging cannot fail the audio response or emit provider exceptions/content.
  try { outcomeSink(event); } catch { /* diagnostic sink only */ }
}
/** One admitted request: its slot, 30 s deadline and disconnect listener. `release()` is idempotent. */
interface Admission { readonly signal: AbortSignal; timedOut(): boolean; release(): void }
/** Throws voice_cancelled (cancel-before-POST) or voice_busy (duplicate live id, per-credential or global limit). */
function admit(scope: string, request: VoiceRequest, disconnect: AbortSignal): Admission {
  pruneCancelled();
  if (cancelled.has(key(scope, request.sessionID, request.requestID))) throw new VoiceError("voice_cancelled", 409);
  // A retried POST with a live requestID must not run beside the original (a cancel would miss it).
  if (active.get(scope)?.some(entry => entry.sessionID === request.sessionID && entry.requestID === request.requestID)) throw new VoiceError("voice_busy", 429);
  if ((active.get(scope)?.length ?? 0) >= VOICE_LIMITS.perCredential || activeTotal() >= VOICE_LIMITS.concurrency) throw new VoiceError("voice_busy", 429);
  const controller = new AbortController();
  const reservation = { sessionID: request.sessionID, requestID: request.requestID, controller };
  active.set(scope, [...(active.get(scope) ?? []), reservation]);
  let timedOut = false;
  const timer = setTimeout(() => { timedOut = true; controller.abort(); }, VOICE_LIMITS.timeoutMs);
  const stop = () => controller.abort();
  disconnect.addEventListener("abort", stop, { once: true });
  if (disconnect.aborted) stop();
  let released = false;
  return {
    signal: controller.signal,
    timedOut: () => timedOut,
    release() {
      if (released) return;
      released = true;
      clearTimeout(timer); disconnect.removeEventListener("abort", stop);
      const remaining = (active.get(scope) ?? []).filter(entry => entry !== reservation);
      if (remaining.length) active.set(scope, remaining); else active.delete(scope);
    },
  };
}
/** The error a request ends with: timeout beats cancel beats the provider's own error. */
function terminalError(admission: Admission, error: unknown): VoiceError {
  if (admission.timedOut()) return new VoiceError("voice_timeout", 504);
  if (admission.signal.aborted) return new VoiceError("voice_cancelled", 409);
  return error instanceof VoiceError ? error : new VoiceError("voice_failed", 502);
}
export async function synthesizeVoice(scope: string, request: VoiceRequest, disconnect: AbortSignal): Promise<Uint8Array> {
  const startedAt = performance.now();
  let stage: VoiceOutcomeMetadata["stage"] = "validation";
  let status = 502; let bytes = 0;
  try {
    const provider = providers.get(request.providerID);
    if (!validVoiceRequest(request as unknown as Record<string, unknown>) || !provider) throw new VoiceError("bad_request", 400);
    stage = "admission";
    const admission = admit(scope, request, disconnect);
    try {
      stage = "availability";
      if (!await provider.available()) throw new VoiceError("voice_unavailable", 503);
      if (admission.signal.aborted) throw new VoiceError("voice_cancelled", 409);
      stage = "synthesis";
      const audio = await provider.synthesize(request, admission.signal);
      if (admission.signal.aborted) throw new VoiceError("voice_cancelled", 409);
      stage = "delivery";
      if (!audio.byteLength || audio.byteLength > provider.descriptor.maxAudioBytes) throw new VoiceError("voice_failed", 502);
      status = 200; bytes = audio.byteLength;
      return audio;
    } catch (error) {
      throw terminalError(admission, error);
    } finally { admission.release(); }
  } catch (error) {
    status = error instanceof VoiceError ? error.status : 502;
    throw error;
  } finally { recordVoiceOutcome(request.providerID, stage, status, startedAt, bytes); }
}
export type VoiceSynthesisResult = { kind: "buffered"; audio: Uint8Array } | { kind: "stream"; stream: VoiceAudioStream; sampleRate: number };
/**
 * Streamed synthesis under the same admission as synthesizeVoice. A provider that cannot
 * stream (no synthesizeStream, or voice_stream_unsupported) falls back to its buffered
 * audio within the same reservation. A live stream keeps its reservation until it ends,
 * fails, is cancelled, or hits the deadline, and records exactly one outcome then.
 */
export async function synthesizeVoiceStream(scope: string, request: VoiceRequest, disconnect: AbortSignal): Promise<VoiceSynthesisResult> {
  const startedAt = performance.now();
  let stage: VoiceOutcomeMetadata["stage"] = "validation";
  let status = 502; let bytes = 0;
  let mode: VoiceStreamOutcome["mode"] = "stream";
  let handedOff = false;
  try {
    const provider = providers.get(request.providerID);
    if (!validVoiceRequest(request as unknown as Record<string, unknown>) || !provider) throw new VoiceError("bad_request", 400);
    stage = "admission";
    const admission = admit(scope, request, disconnect);
    try {
      stage = "availability";
      if (!await provider.available()) throw new VoiceError("voice_unavailable", 503);
      if (admission.signal.aborted) throw new VoiceError("voice_cancelled", 409);
      stage = "synthesis";
      let inner: VoiceAudioStream | null = null;
      if (provider.synthesizeStream) {
        try { inner = await provider.synthesizeStream(request, admission.signal); }
        catch (error) {
          if (admission.signal.aborted || !(error instanceof VoiceError && error.code === "voice_stream_unsupported")) throw error;
        }
      }
      if (!inner) {
        mode = "stream_fallback";
        const audio = await provider.synthesize(request, admission.signal);
        if (admission.signal.aborted) throw new VoiceError("voice_cancelled", 409);
        stage = "delivery";
        if (!audio.byteLength || audio.byteLength > provider.descriptor.maxAudioBytes) throw new VoiceError("voice_failed", 502);
        status = 200; bytes = audio.byteLength;
        return { kind: "buffered", audio };
      }
      if (admission.signal.aborted) { inner.cancel(); throw new VoiceError("voice_cancelled", 409); }
      stage = "delivery";
      const sampleRate = provider.descriptor.sampleRate ?? OMNI_VOICE_STREAM.sampleRate;
      const limit = provider.descriptor.maxStreamBytes ?? streamByteLimit(sampleRate);
      if (!inner.first.byteLength || inner.first.byteLength > limit) { inner.cancel(); throw new VoiceError("voice_failed", 502); }
      const stream = liveStream(inner, admission, request.providerID, startedAt, performance.now() - startedAt, limit);
      handedOff = true;
      return { kind: "stream", stream, sampleRate };
    } catch (error) {
      throw terminalError(admission, error);
    } finally { if (!handedOff) admission.release(); }
  } catch (error) {
    status = error instanceof VoiceError ? error.status : 502;
    throw error;
  } finally { if (!handedOff) recordVoiceOutcome(request.providerID, stage, status, startedAt, bytes, { mode }); }
}
/** Wraps a provider stream so the admission is released and one outcome recorded on whichever end comes first. */
function liveStream(inner: VoiceAudioStream, admission: Admission, providerID: string, startedAt: number, firstByteMs: number, limit: number): VoiceAudioStream {
  let bytes = inner.first.byteLength;
  let settled = false;
  let failure: VoiceError | null = null;
  let wake!: (error: VoiceError) => void;
  // Rejects once the stream fails, so a pending next() ends even if the provider's read hangs.
  const halted = new Promise<never>((_, reject) => { wake = reject; });
  halted.catch(() => {});
  const settle = (status: number): boolean => {
    if (settled) return false;
    settled = true;
    admission.signal.removeEventListener("abort", onAbort);
    admission.release();
    recordVoiceOutcome(providerID, "delivery", status, startedAt, bytes, { mode: "stream", firstByteMs });
    return true;
  };
  const fail = (error: VoiceError): VoiceError => {
    if (settle(error.status)) { failure = error; wake(error); inner.cancel(); }
    return failure ?? error;
  };
  // Deadline, DELETE and client disconnect all abort the admission's signal.
  const onAbort = () => { fail(terminalError(admission, null)); };
  admission.signal.addEventListener("abort", onAbort, { once: true });
  return {
    first: inner.first,
    async next() {
      if (failure) throw failure;
      if (settled) return null;
      let chunk: Uint8Array | null;
      try { chunk = await Promise.race([inner.next(), halted]); }
      catch (error) { throw fail(terminalError(admission, error)); }
      if (failure) throw failure;
      if (chunk === null) { settle(200); return null; }
      bytes += chunk.byteLength;
      if (bytes > limit) throw fail(new VoiceError("voice_failed", 502));
      return chunk;
    },
    cancel() { fail(new VoiceError("voice_cancelled", 409)); },
  };
}

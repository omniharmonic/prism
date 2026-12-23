/**
 * The `openai-speech` voice engine: any model served as `POST <base>/v1/audio/speech` on the tailnet or
 * on loopback (the Studio's Orpheus service is the first). Never logs or retains text, audio or the token.
 */
import { VoiceError, looksLikeMp3 } from "./voice-error";
import type { VoiceAudioStream, VoiceHealth, VoiceProvider, VoiceProviderDescriptor, VoiceRequest, VoiceUnavailableReason } from "./voice-synthesis";

export const OMNI_VOICE_DESCRIPTOR: VoiceProviderDescriptor = Object.freeze({
  id: "omni-voice", name: "Orpheus", cloud: false, location: "studio",
  disclosure: "Response text is synthesized on your Mac Studio.",
  defaultVoiceID: "tara", voices: Object.freeze([{ id: "tara", name: "Tara", language: "en-US" }]),
  maxCharacters: 300, maxAudioBytes: 1_048_576, contentType: "audio/mpeg",
  streams: true, sampleRate: 24_000, maxStreamBytes: 1_728_000, packChars: 120, clauseChars: 60,
});
/** The default engine's stream: mono s16le, 36 s at 24 kHz. Other engines carry their own in the descriptor. */
export const OMNI_VOICE_STREAM = Object.freeze({ contentType: "audio/pcm", sampleRate: 24_000, maxBytes: 1_728_000 });
/** Longest stream an engine may send: 36 s of mono s16le. */
export const streamByteLimit = (sampleRate: number): number => sampleRate * 2 * 36;
const HEALTH_TIMEOUT_MS = 2000;
const HEALTH_CACHE_MS = 10_000;
/** A real (tiny) synthesis: how long it may take, and how long its answer is believed. */
const PROBE_TIMEOUT_MS = 6000;
const PROBE_OK_MS = 60_000;
const PROBE_FAILED_MS = 15_000;
/** A stale answer is still shown (while a fresh check runs in the background) up to this age. */
const PROBE_STALE_MS = 600_000;
const PROBE_TEXT = "Okay.";
/** Connect and response-headers budget for synthesis; cleared once headers arrive. */
const CONNECT_TIMEOUT_MS = 5000;
const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]"]);

/** https on a tailnet (*.ts.net) host, or http on loopback. Returns the normalized base or null. */
export function parseOmniVoiceUrl(value: string | undefined): string | null {
  if (!value) return null;
  let url: URL;
  try { url = new URL(value); } catch { return null; }
  if (url.username || url.password || url.search || url.hash) return null;
  const host = url.hostname.toLowerCase();
  const tailnet = url.protocol === "https:" && host.endsWith(".ts.net") && host.length > ".ts.net".length;
  const loopback = url.protocol === "http:" && LOOPBACK.has(host);
  if (!tailnet && !loopback) return null;
  return url.origin + url.pathname.replace(/\/+$/, "");
}

const looksLikeWav = (audio: Uint8Array): boolean =>
  audio.byteLength >= 44 && audio[0] === 0x52 && audio[1] === 0x49 && audio[2] === 0x46 && audio[3] === 0x46 &&
  audio[8] === 0x57 && audio[9] === 0x41 && audio[10] === 0x56 && audio[11] === 0x45;

interface State { available: boolean; streams: boolean; reason?: VoiceUnavailableReason; status?: number }
const NOT_READY: State = { available: false, streams: false, reason: "unreachable" };

/**
 * One line per change of an engine's health (never per check): what flipped, why, and the service's
 * HTTP status when it answered. Carries no text, audio, URL or token. Without it a greyed-out engine
 * leaves no trace in the server log (the Orpheus outage of 2026-12-08 had none).
 */
export interface VoiceHealthChange {
  event: "omni_voice_health";
  provider: string;
  available: boolean;
  reason?: VoiceUnavailableReason;
  status?: number;
  /** `probe`: the tiny health synthesis; `request`: a real reply's outcome. */
  via: "probe" | "request";
}
const defaultHealthLog = (change: VoiceHealthChange): void => { console.log(JSON.stringify(change)); };

export interface OpenAISpeechOptions {
  url: string;
  token?: string;
  fetch?: typeof fetch;
  now?: () => number;
  /** The engine as the app sees it. Default: the Studio's Orpheus voice. */
  descriptor?: VoiceProviderDescriptor;
  /** Sent as `model` when set. */
  model?: string;
  /**
   * How "is it up?" is answered. `endpoint` (default) asks the service's own `GET /health`
   * (`{ready, stream}`), which only this server's Studio service has. `synthesis` makes a tiny real
   * synthesis, so it works for any OpenAI-style service and cannot say "up" while calls fail.
   */
  health?: "endpoint" | "synthesis";
  /** `synthesis` health only: whether the service streams PCM (`endpoint` health learns it from `/health`). */
  streams?: boolean;
  /** Where health changes are written. Default: one JSON line on stdout. */
  healthLog?: (change: VoiceHealthChange) => void;
}

export function createOmniVoiceProvider(opts: OpenAISpeechOptions): VoiceProvider {
  const base = parseOmniVoiceUrl(opts.url);
  const doFetch = opts.fetch ?? fetch;
  const now = opts.now ?? Date.now;
  const descriptor = opts.descriptor ?? OMNI_VOICE_DESCRIPTOR;
  const bySynthesis = opts.health === "synthesis";
  const wav = descriptor.contentType === "audio/wav";
  const format = wav ? "wav" : "mp3";
  const validAudio = (audio: Uint8Array): boolean => (wav ? looksLikeWav(audio) : audio.byteLength >= 4 && looksLikeMp3(audio));
  const sampleRate = descriptor.sampleRate ?? OMNI_VOICE_STREAM.sampleRate;
  const streamLimit = descriptor.maxStreamBytes ?? streamByteLimit(sampleRate);
  const model = opts.model ? { model: opts.model } : {};
  const authorization = (): Record<string, string> => opts.token ? { authorization: `Bearer ${opts.token}` } : {};
  let cache: ({ expires: number; checkedAt: number } & State) | null = null;
  let inFlight: Promise<State> | null = null;
  /** A slow probe on an engine that was up gets one more chance before it is greyed out. */
  let excusedTimeout = false;
  const healthLog = opts.healthLog ?? defaultHealthLog;
  const remember = (state: State, ms: number, via: VoiceHealthChange["via"] = "probe"): State => {
    const before = cache;
    cache = { expires: now() + ms, checkedAt: now(), ...state };
    if (!before || before.available !== state.available || (!state.available && before.reason !== state.reason)) {
      try {
        healthLog({ event: "omni_voice_health", provider: descriptor.id, available: state.available,
          ...(state.available ? {} : { reason: state.reason ?? "failed" }), ...(state.status ? { status: state.status } : {}), via });
      } catch { /* a diagnostic sink never fails a check */ }
    }
    return state;
  };
  // A Studio that drops mid-session must not keep looking healthy: a transport
  // failure or a 503 overrides the cached health result for the cache period.
  const markUnavailable = (status?: number) => { remember({ available: false, streams: false, reason: "unreachable", ...(status ? { status } : {}) }, bySynthesis ? PROBE_FAILED_MS : HEALTH_CACHE_MS, "request"); };
  /** A reply that was just synthesized (buffered, or a stream that sent audio) is the best health check there is. */
  const markAvailable = () => { if (bySynthesis) { excusedTimeout = false; remember({ available: true, streams: opts.streams === true }, PROBE_OK_MS, "request"); } };
  const checkEndpoint = async (): Promise<State> => {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<State>(resolve => { timer = setTimeout(() => { controller.abort(); resolve({ ...NOT_READY, reason: "timeout" }); }, HEALTH_TIMEOUT_MS); });
    const probe = (async (): Promise<State> => {
      const response = await doFetch(`${base}/health`, { method: "GET", headers: authorization(), redirect: "error", signal: controller.signal });
      if (response.status === 401 || response.status === 403) return { ...NOT_READY, reason: "unauthorized" };
      if (response.status !== 200) return { ...NOT_READY, reason: "failed" };
      const body = await response.json() as { ready?: unknown; stream?: unknown };
      return body.ready === true ? { available: true, streams: body.stream === true } : { ...NOT_READY, reason: "starting" };
    })().catch(() => NOT_READY);
    try { return await Promise.race([probe, timeout]); } finally { clearTimeout(timer); }
  };
  /** One short real synthesis in the engine's default voice. The audio is checked and dropped. */
  const checkSynthesis = async (): Promise<State> => {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<State>(resolve => { timer = setTimeout(() => { controller.abort(); resolve({ ...NOT_READY, reason: "timeout" }); }, PROBE_TIMEOUT_MS); });
    const probe = (async (): Promise<State> => {
      const response = await doFetch(`${base}/v1/audio/speech`, {
        method: "POST", redirect: "error", signal: controller.signal,
        headers: { "content-type": "application/json", ...authorization() },
        body: JSON.stringify({ ...model, input: PROBE_TEXT, voice: descriptor.defaultVoiceID, response_format: format }),
      });
      if (response.status === 401 || response.status === 403) { void response.body?.cancel().catch(() => {}); return { ...NOT_READY, reason: "unauthorized", status: response.status }; }
      if (response.status !== 200 || !response.body) { void response.body?.cancel().catch(() => {}); return { ...NOT_READY, reason: "failed", status: response.status }; }
      const reader = response.body.getReader();
      const chunks: Uint8Array[] = [];
      let total = 0;
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.byteLength;
        if (total > descriptor.maxAudioBytes) { void reader.cancel().catch(() => {}); return { ...NOT_READY, reason: "failed" }; }
        chunks.push(value);
      }
      const audio = new Uint8Array(total);
      let offset = 0;
      for (const chunk of chunks) { audio.set(chunk, offset); offset += chunk.byteLength; }
      return validAudio(audio) ? { available: true, streams: opts.streams === true } : { ...NOT_READY, reason: "failed", status: 200 };
    })().catch(() => NOT_READY);
    try { return await Promise.race([probe, timeout]); } finally { clearTimeout(timer); }
  };
  const refresh = (): Promise<State> => {
    inFlight ??= (bySynthesis ? checkSynthesis() : checkEndpoint())
      .then(result => {
        if (!bySynthesis) return remember(result, HEALTH_CACHE_MS);
        // Orpheus on a busy GPU can take longer than the probe allows while it still speaks. One slow
        // probe right after a good answer keeps the engine up; a second one in a row greys it out.
        if (result.reason === "timeout" && cache?.available && !excusedTimeout) {
          excusedTimeout = true;
          return remember({ available: true, streams: opts.streams === true }, PROBE_FAILED_MS);
        }
        excusedTimeout = false;
        return remember(result, result.available ? PROBE_OK_MS : PROBE_FAILED_MS);
      })
      .finally(() => { inFlight = null; });
    return inFlight;
  };
  const health = async (): Promise<State> => {
    if (cache && cache.expires > now()) return cache;
    // A real synthesis takes a second or more: show the last answer and check again behind it.
    if (bySynthesis && cache && now() - cache.checkedAt < PROBE_STALE_MS) { void refresh(); return cache; }
    return refresh();
  };
  /** The request path never spends a probe before a reply: it tries, unless a fresh check just failed. */
  const usable = async (): Promise<State> => {
    if (!bySynthesis) return health();
    if (cache && cache.expires > now()) return cache;
    return { available: true, streams: opts.streams === true };
  };
  return {
    descriptor,
    async available() {
      if (!base) return false;
      return (await usable()).available;
    },
    async health(): Promise<VoiceHealth> {
      if (!base) return { available: false, reason: "not_configured", checkedAt: null };
      const state = await health();
      return { available: state.available, ...(state.available || !state.reason ? {} : { reason: state.reason }), checkedAt: cache?.checkedAt ?? null };
    },
    peekHealth(): VoiceHealth | null {
      if (!base) return { available: false, reason: "not_configured", checkedAt: null };
      return cache ? { available: cache.available, ...(cache.available || !cache.reason ? {} : { reason: cache.reason }), checkedAt: cache.checkedAt } : null;
    },
    async synthesizeStream(request: VoiceRequest, signal: AbortSignal): Promise<VoiceAudioStream> {
      if (!base) throw new VoiceError("voice_unavailable", 503);
      if (signal.aborted) throw new VoiceError("voice_cancelled", 409);
      const unsupported = () => new VoiceError("voice_stream_unsupported", 502);
      if (!(await usable()).streams) throw unsupported();
      if (signal.aborted) throw new VoiceError("voice_cancelled", 409);
      // The fetch signal follows the caller for the whole stream; the connect timer covers only the wait for headers.
      const controller = new AbortController();
      let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
      let released = false;
      const cancelReader = () => { if (reader && !released) { released = true; void reader.cancel().catch(() => {}); } };
      const forward = () => { controller.abort(); cancelReader(); };
      signal.addEventListener("abort", forward, { once: true });
      const finish = () => { signal.removeEventListener("abort", forward); };
      const connectTimer = setTimeout(() => controller.abort(), CONNECT_TIMEOUT_MS);
      try {
        let response: Response;
        try {
          response = await doFetch(`${base}/v1/audio/speech`, {
            method: "POST", redirect: "error", signal: controller.signal,
            headers: { "content-type": "application/json", ...authorization() },
            body: JSON.stringify({ ...model, input: request.text, voice: request.voiceID, response_format: "pcm", stream: true }),
          });
        } catch {
          if (signal.aborted) throw new VoiceError("voice_cancelled", 409);
          markUnavailable();
          throw new VoiceError("voice_unavailable", 503);
        } finally { clearTimeout(connectTimer); }
        if (response.status === 503) { markUnavailable(503); void response.body?.cancel().catch(() => {}); throw new VoiceError("voice_unavailable", 503); }
        const type = (response.headers.get("content-type") ?? "").split(";")[0]!.trim().toLowerCase();
        if (response.status !== 200 || !response.body || type !== OMNI_VOICE_STREAM.contentType ||
          response.headers.get("x-audio-sample-rate") !== String(sampleRate)) {
          void response.body?.cancel().catch(() => {});
          throw unsupported();
        }
        const source = response.body.getReader();
        reader = source;
        let total = 0;
        let first: Uint8Array | undefined;
        try {
          while (!first) {
            const { done, value } = await source.read();
            if (signal.aborted) throw new VoiceError("voice_cancelled", 409);
            if (done) throw unsupported();
            if (value.byteLength) first = value;
          }
        } catch (error) {
          cancelReader();
          if (error instanceof VoiceError) throw error;
          throw signal.aborted ? new VoiceError("voice_cancelled", 409) : unsupported();
        }
        total = first.byteLength;
        if (total > streamLimit) { cancelReader(); throw new VoiceError("voice_failed", 502); }
        // Audio is arriving: the engine works, whatever the last probe said.
        markAvailable();
        let ended = false;
        const stop = () => { ended = true; cancelReader(); finish(); };
        return {
          first,
          async next() {
            if (signal.aborted) { stop(); throw new VoiceError("voice_cancelled", 409); }
            if (ended) return null;
            for (;;) {
              let result: ReadableStreamReadResult<Uint8Array>;
              try { result = await source.read(); }
              catch { stop(); throw signal.aborted ? new VoiceError("voice_cancelled", 409) : new VoiceError("voice_failed", 502); }
              if (signal.aborted) { stop(); throw new VoiceError("voice_cancelled", 409); }
              if (result.done) { ended = true; released = true; finish(); return null; }
              if (!result.value.byteLength) continue;
              total += result.value.byteLength;
              if (total > streamLimit) { stop(); throw new VoiceError("voice_failed", 502); }
              return result.value;
            }
          },
          cancel() { stop(); },
        };
      } catch (error) {
        finish();
        if (error instanceof VoiceError) throw error;
        if (signal.aborted) throw new VoiceError("voice_cancelled", 409);
        throw new VoiceError("voice_failed", 502);
      }
    },
    async synthesize(request: VoiceRequest, signal: AbortSignal) {
      if (!base) throw new VoiceError("voice_unavailable", 503);
      if (signal.aborted) throw new VoiceError("voice_cancelled", 409);
      const max = descriptor.maxAudioBytes;
      // The fetch signal follows the caller's signal, plus a connect/headers
      // timeout so an unreachable Studio fails fast instead of at the deadline.
      const controller = new AbortController();
      const forward = () => controller.abort();
      signal.addEventListener("abort", forward, { once: true });
      const connectTimer = setTimeout(() => controller.abort(), CONNECT_TIMEOUT_MS);
      try {
        let response: Response;
        try {
          response = await doFetch(`${base}/v1/audio/speech`, {
            method: "POST", redirect: "error", signal: controller.signal,
            headers: { "content-type": "application/json", ...authorization() },
            body: JSON.stringify({ ...model, input: request.text, voice: request.voiceID, response_format: format }),
          });
        } catch {
          if (signal.aborted) throw new VoiceError("voice_cancelled", 409);
          markUnavailable();
          throw new VoiceError("voice_unavailable", 503);
        } finally { clearTimeout(connectTimer); }
        if (response.status === 503) { markUnavailable(503); void response.body?.cancel().catch(() => {}); throw new VoiceError("voice_unavailable", 503); }
        if (response.status !== 200 || !response.body) { void response.body?.cancel().catch(() => {}); throw new VoiceError("voice_failed", 502); }
        const declared = Number(response.headers.get("content-length"));
        if (Number.isFinite(declared) && declared > max) { void response.body.cancel().catch(() => {}); throw new VoiceError("voice_failed", 502); }
        const reader = response.body.getReader();
        const chunks: Uint8Array[] = [];
        let total = 0;
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          total += value.byteLength;
          if (total > max) { void reader.cancel().catch(() => {}); throw new VoiceError("voice_failed", 502); }
          chunks.push(value);
        }
        const audio = new Uint8Array(total);
        let offset = 0;
        for (const chunk of chunks) { audio.set(chunk, offset); offset += chunk.byteLength; }
        if (!validAudio(audio)) throw new VoiceError("voice_failed", 502);
        markAvailable();
        return audio;
      } catch (error) {
        if (error instanceof VoiceError) throw error;
        if (signal.aborted) throw new VoiceError("voice_cancelled", 409);
        throw new VoiceError("voice_failed", 502);
      } finally {
        clearTimeout(connectTimer);
        signal.removeEventListener("abort", forward);
      }
    },
  };
}
/** The generic name for the same adapter. */
export const createOpenAISpeechProvider = createOmniVoiceProvider;

/**
 * The Omni voice for integrations on this machine. Mounted at `/api/omni/hooks/voice`, so every route
 * here is behind the hook gate in routes/omni.ts: a loopback request with the service token.
 *
 * One synthesis path for everything that speaks as Omni outside the app:
 *  - `GET  /`                  the owner's setting, its fallback chain and each engine's passage limits;
 *  - `POST /synthesis`         one passage with a named step of the chain, streamed (Omni speaking in a
 *                              meeting: it cuts the reply into passages itself and checks each one);
 *  - `POST /v1/audio/speech`   an OpenAI-style speech endpoint (Hermes' own text-to-speech, so Telegram
 *                              voice replies): the caller's `model` and `voice` are ignored, the owner's
 *                              setting decides, and this server walks the chain.
 *
 * All three follow "Omni voice is powered by…" (omni/voice-settings.ts) and use the engines this
 * server is configured with (omni/voice-engines.ts): local engines only, whose URLs and tokens never
 * leave this process. Nothing here writes the setting. Text and audio are never kept or logged.
 */
import { Hono, type Context } from "hono";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readCapped } from "./actions";
import { bufferedResponse, streamedResponse } from "./omni-voice";
import { ffmpegPath } from "../comms/audio-transcode";
import { omniConfig } from "../omni/config";
import { omniVoiceSetting } from "../omni/voice-settings";
import { synthesizeVoiceStream, validVoiceRequest, voiceEngineList, voiceProviderDescriptor, VoiceError, VOICE_LIMITS, type VoiceProviderDescriptor } from "../omni/voice-synthesis";

export const omniVoiceHooks = new Hono();
/** Separate admission scopes, so a meeting passage and a Telegram voice note never crowd each other out. */
const MEETING_SCOPE = "hook:meeting", SPEECH_SCOPE = "hook:speech";
/** A busy engine (its admission limit) is waited for, not skipped: skipping would change the voice. */
const BUSY_RETRIES = 20, BUSY_WAIT_MS = 250;

async function body(c: Context): Promise<Record<string, unknown> | null> {
  const text = await readCapped(c.req.raw, 64 * 1024);
  try { const value = text === null ? null : JSON.parse(text); return value && typeof value === "object" && !Array.isArray(value) ? value : null; } catch { return null; }
}
const failure = (c: Context, error: unknown): Response => {
  const e = error instanceof VoiceError ? error : new VoiceError("voice_failed", 502);
  return c.json({ error: e.code }, e.status as 400);
};

/** `engines` is what a caller needs to cut text into passages for each engine in the chain (the limits the app reads from /voice/providers). Runs no engine check. */
omniVoiceHooks.get("/", (c) => c.json({
  omniVoice: omniVoiceSetting(omniConfig.ownerEmail()),
  engines: voiceEngineList().map(d => ({
    id: d.id, name: d.name, defaultVoiceID: d.defaultVoiceID, maxCharacters: d.maxCharacters,
    packChars: Math.min(d.packChars ?? d.maxCharacters, d.maxCharacters), clauseChars: d.clauseChars ?? null,
    streams: d.streams ?? false, sampleRate: d.sampleRate ?? 24_000, contentType: d.contentType,
  })),
}));

/**
 * One passage. Body `{engineID, voiceID, text}`. The pair must be a step of the owner's chain (his
 * choice, or another engine's default voice), so a caller can follow the Omni voice but cannot pick a
 * voice of its own. Answers like `/voice/synthesis/stream`: mono s16le PCM with `X-Audio-Sample-Rate`
 * when the engine streams, else that engine's buffered audio.
 */
omniVoiceHooks.post("/synthesis", async (c) => {
  const b = await body(c);
  if (!b || Object.keys(b).sort().join(",") !== "engineID,text,voiceID" || typeof b.engineID !== "string" || typeof b.voiceID !== "string" || typeof b.text !== "string") return c.json({ error: "bad_request", detail: "engineID, voiceID and text are required" }, 400);
  const inChain = omniVoiceSetting(omniConfig.ownerEmail()).chain.some(s => s.kind === "engine" && s.engineID === b.engineID && s.voiceID === b.voiceID);
  if (!inChain) return c.json({ error: "not_in_voice_chain" }, 400);
  const input = { sessionID: randomUUID(), requestID: randomUUID(), providerID: b.engineID, voiceID: b.voiceID, text: b.text };
  if (!validVoiceRequest(input)) return c.json({ error: "bad_request" }, 400);
  const descriptor = voiceProviderDescriptor(input.providerID)!;
  try {
    const result = await synthesizeVoiceStream(MEETING_SCOPE, input, c.req.raw.signal);
    const response = result.kind === "buffered" ? bufferedResponse(result.audio, descriptor) : streamedResponse(result.stream, result.sampleRate);
    response.headers.set("X-Omni-Voice-Engine", descriptor.id);
    return response;
  } catch (error) { return failure(c, error); }
});

// ── OpenAI-style speech: the whole text, in the owner's voice, in the format asked for ─────────────

export const SPEECH_FORMATS = ["opus", "mp3", "wav", "pcm", "flac", "aac"] as const;
type SpeechFormat = (typeof SPEECH_FORMATS)[number];
const CONTENT_TYPE: Record<SpeechFormat, string> = { opus: "audio/ogg", mp3: "audio/mpeg", wav: "audio/wav", pcm: "audio/pcm", flac: "audio/flac", aac: "audio/aac" };
/** ffmpeg output arguments per format. Opus at 48 kHz mono in an Ogg container is what a voice note is. */
const ENCODE: Record<Exclude<SpeechFormat, "wav" | "pcm">, string[]> = {
  opus: ["-c:a", "libopus", "-b:a", "48k", "-ar", "48000", "-ac", "1", "-f", "ogg"],
  mp3: ["-c:a", "libmp3lame", "-b:a", "96k", "-f", "mp3"],
  flac: ["-c:a", "flac", "-f", "flac"],
  aac: ["-c:a", "aac", "-b:a", "96k", "-f", "adts"],
};
const FFMPEG_TIMEOUT_MS = 30_000;
const MAX_OUTPUT_BYTES = 64 * 1024 * 1024;

/** `text` in pieces of at most `max` characters, cut after a sentence where one ends in reach, else between words. */
export function splitForSpeech(text: string, max: number): string[] {
  const out: string[] = [];
  let rest = text.replace(/\s+/g, " ").trim();
  while (rest.length > max) {
    const head = rest.slice(0, max + 1);
    let cut = -1;
    for (const m of head.matchAll(/[.!?…]["')\]]*\s/g)) cut = m.index! + m[0].length;
    if (cut < max / 3) cut = head.lastIndexOf(" ");
    if (cut <= 0) cut = max;
    out.push(rest.slice(0, cut).trim());
    rest = rest.slice(cut).trim();
  }
  if (rest) out.push(rest);
  return out.filter(Boolean);
}

/** The samples of a canonical PCM WAV (mono, 16-bit), or null when it is anything else. */
export function wavPcm(audio: Uint8Array): { pcm: Uint8Array; sampleRate: number } | null {
  if (audio.byteLength < 44) return null;
  const v = new DataView(audio.buffer, audio.byteOffset, audio.byteLength);
  const tag = (o: number) => String.fromCharCode(audio[o]!, audio[o + 1]!, audio[o + 2]!, audio[o + 3]!);
  if (tag(0) !== "RIFF" || tag(8) !== "WAVE") return null;
  let rate = 0, ok = false;
  for (let o = 12; o + 8 <= audio.byteLength;) {
    const id = tag(o), size = v.getUint32(o + 4, true);
    if (id === "fmt " && size >= 16) { ok = v.getUint16(o + 8, true) === 1 && v.getUint16(o + 10, true) === 1 && v.getUint16(o + 22, true) === 16; rate = v.getUint32(o + 12, true); }
    // A streamed WAV may state a size of 0 or 0xFFFFFFFF: the samples are then the rest of the file.
    if (id === "data") return ok && rate ? { pcm: audio.subarray(o + 8, size && o + 8 + size <= audio.byteLength ? o + 8 + size : audio.byteLength), sampleRate: rate } : null;
    o += 8 + size + (size % 2);
  }
  return null;
}

export function pcmWav(pcm: Uint8Array, sampleRate: number): Uint8Array {
  const out = new Uint8Array(44 + pcm.byteLength), v = new DataView(out.buffer);
  const put = (o: number, s: string) => { for (let i = 0; i < s.length; i++) out[o + i] = s.charCodeAt(i); };
  put(0, "RIFF"); v.setUint32(4, 36 + pcm.byteLength, true); put(8, "WAVE"); put(12, "fmt "); v.setUint32(16, 16, true);
  v.setUint16(20, 1, true); v.setUint16(22, 1, true); v.setUint32(24, sampleRate, true); v.setUint32(28, sampleRate * 2, true);
  v.setUint16(32, 2, true); v.setUint16(34, 16, true); put(36, "data"); v.setUint32(40, pcm.byteLength, true);
  out.set(pcm, 44);
  return out;
}

type Ffmpeg = (args: string[], input: Uint8Array, signal: AbortSignal) => Promise<Uint8Array | null>;
/** One ffmpeg run: an argument vector (never a shell), audio in on stdin, audio out on stdout. Null = it failed or is not installed. */
const runFfmpeg: Ffmpeg = (args, input, signal) => new Promise(resolve => {
  const exe = ffmpegPath();
  if (!exe) { resolve(null); return; }
  const child = spawn(exe, ["-hide_banner", "-loglevel", "error", ...args], { stdio: ["pipe", "pipe", "ignore"] });
  const chunks: Buffer[] = [];
  let size = 0, done = false;
  const finish = (value: Uint8Array | null) => { if (done) return; done = true; clearTimeout(timer); signal.removeEventListener("abort", stop); resolve(value); };
  const stop = () => { child.kill("SIGKILL"); finish(null); };
  const timer = setTimeout(stop, FFMPEG_TIMEOUT_MS);
  signal.addEventListener("abort", stop, { once: true });
  child.stdout.on("data", (d: Buffer) => { size += d.byteLength; if (size > MAX_OUTPUT_BYTES) stop(); else chunks.push(d); });
  child.on("error", () => finish(null));
  child.on("close", code => finish(code === 0 && size > 0 ? new Uint8Array(Buffer.concat(chunks)) : null));
  child.stdin.on("error", () => { /* ffmpeg closed its input: the exit code says why */ });
  child.stdin.end(Buffer.from(input.buffer, input.byteOffset, input.byteLength));
});
let ffmpeg: Ffmpeg = runFfmpeg;
/** Tests: replace the encoder (null restores the real one). */
export function setSpeechFfmpegForTests(fn: Ffmpeg | null): void { ffmpeg = fn ?? runFfmpeg; }

/** Every piece of `text` from one engine, as mono s16le PCM. Throws when any piece gives no usable audio. */
async function engineSpeech(d: VoiceProviderDescriptor, voiceID: string, text: string, signal: AbortSignal): Promise<{ pcm: Uint8Array; sampleRate: number }> {
  const parts: Uint8Array[] = [];
  let sampleRate = d.sampleRate ?? 24_000;
  for (const piece of splitForSpeech(text, d.maxCharacters)) {
    let result: Awaited<ReturnType<typeof synthesizeVoiceStream>>;
    for (let attempt = 0; ; attempt++) {
      try { result = await synthesizeVoiceStream(SPEECH_SCOPE, { sessionID: randomUUID(), requestID: randomUUID(), providerID: d.id, voiceID, text: piece }, signal); break; }
      catch (error) {
        if (!(error instanceof VoiceError && error.code === "voice_busy") || attempt >= BUSY_RETRIES || signal.aborted) throw error;
        await new Promise(r => setTimeout(r, BUSY_WAIT_MS));
      }
    }
    if (result.kind === "stream") {
      sampleRate = result.sampleRate;
      parts.push(result.stream.first);
      for (let chunk = await result.stream.next(); chunk !== null; chunk = await result.stream.next()) parts.push(chunk);
      continue;
    }
    let decoded = wavPcm(result.audio);
    if (!decoded) {
      // Compressed audio (an MP3 engine that does not stream): ffmpeg reads it back to samples.
      const pcm = await ffmpeg(["-i", "pipe:0", "-f", "s16le", "-ar", String(sampleRate), "-ac", "1", "pipe:1"], result.audio, signal);
      if (!pcm) throw new VoiceError("voice_failed", 502);
      decoded = { pcm, sampleRate };
    }
    if (parts.length && decoded.sampleRate !== sampleRate) throw new VoiceError("voice_failed", 502);
    sampleRate = decoded.sampleRate;
    parts.push(decoded.pcm);
  }
  const total = parts.reduce((n, p) => n + p.byteLength, 0);
  if (!total) throw new VoiceError("voice_failed", 502);
  const pcm = new Uint8Array(total);
  let at = 0;
  for (const p of parts) { pcm.set(p, at); at += p.byteLength; }
  return { pcm, sampleRate };
}

/**
 * `POST /v1/audio/speech` — the OpenAI speech shape: `{input, response_format?, model?, voice?, speed?, …}`.
 * `model` and `voice` are accepted and IGNORED: the owner's Omni voice setting decides, so a caller's
 * configuration never has to change when he picks another voice. This server walks the chain itself
 * (his choice, then each other engine with its default voice); an engine that fails is left for the
 * next one and the whole text is spoken by one engine, never half by each. `response_format`: `opus`
 * (Ogg/Opus, a voice note), `mp3` (default), `wav`, `pcm`, `flac`, `aac`. Without ffmpeg on this
 * machine the compressed formats are answered as WAV with an honest `Content-Type`.
 * `503 voice_unavailable` when no engine of the chain spoke.
 */
omniVoiceHooks.post("/v1/audio/speech", async (c) => {
  const startedAt = performance.now();
  const b = await body(c);
  const text = typeof b?.input === "string" ? b.input.trim() : "";
  const asked = b?.response_format === undefined ? "mp3" : b.response_format;
  if (!b || !text || text.length > VOICE_LIMITS.characters) return c.json({ error: "bad_request", detail: `input is required, at most ${VOICE_LIMITS.characters} characters` }, 400);
  if (typeof asked !== "string" || !(SPEECH_FORMATS as readonly string[]).includes(asked)) return c.json({ error: "bad_request", detail: "response_format must be one of " + SPEECH_FORMATS.join(", ") }, 400);
  const format = asked as SpeechFormat;
  const steps = omniVoiceSetting(omniConfig.ownerEmail()).chain.filter((s): s is { kind: "engine"; engineID: string; voiceID: string } => s.kind === "engine");
  const signal = c.req.raw.signal;
  let last: unknown = new VoiceError("voice_unavailable", 503);
  let skipped = 0;
  for (const step of steps) {
    const descriptor = voiceProviderDescriptor(step.engineID);
    if (!descriptor) continue;
    let speech: { pcm: Uint8Array; sampleRate: number };
    try { speech = await engineSpeech(descriptor, step.voiceID, text, signal); }
    catch (error) { if (signal.aborted) return failure(c, new VoiceError("voice_cancelled", 409)); last = error; skipped++; continue; }
    let audio: Uint8Array | null, type = CONTENT_TYPE[format];
    if (format === "pcm") audio = speech.pcm;
    else if (format === "wav") audio = pcmWav(speech.pcm, speech.sampleRate);
    else {
      audio = await ffmpeg(["-f", "s16le", "-ar", String(speech.sampleRate), "-ac", "1", "-i", "pipe:0", ...ENCODE[format], "pipe:1"], speech.pcm, signal);
      if (!audio) { audio = pcmWav(speech.pcm, speech.sampleRate); type = CONTENT_TYPE.wav; }
    }
    // Ids from configuration and numbers only: which voice spoke, never what it said.
    console.log(JSON.stringify({ event: "omni_voice_hook_speech", engine: descriptor.id, voice: step.voiceID, format: type, chars: text.length, bytes: audio.byteLength, skipped, ms: Math.round(performance.now() - startedAt) }));
    return new Response(audio as BodyInit, { headers: {
      "Content-Type": type, "Content-Length": String(audio.byteLength), "Cache-Control": "no-store, private", "X-Content-Type-Options": "nosniff",
      "X-Omni-Voice-Engine": descriptor.id, "X-Omni-Voice-Voice": step.voiceID, ...(format === "pcm" ? { "X-Audio-Sample-Rate": String(speech.sampleRate) } : {}),
    } });
  }
  console.log(JSON.stringify({ event: "omni_voice_hook_speech", engine: null, format: CONTENT_TYPE[format], chars: text.length, bytes: 0, skipped, ms: Math.round(performance.now() - startedAt) }));
  return failure(c, last instanceof VoiceError && last.status !== 400 ? new VoiceError("voice_unavailable", 503) : last);
});

/** Mounted after Omni's enabled, owner session/device and mutation CSRF gates. */
import { Hono, type Context } from "hono";
import { getCookie } from "hono/cookie";
import { createHash } from "node:crypto";
import { resolveActor, requestVia } from "../auth/actor";
import { consumeRateLimit } from "../middleware/ratelimit";
import { readCapped } from "./actions";
import { recordVoiceOutcome, validVoiceRequest, voiceProviderDescriptor, VOICE_UUID, VoiceError, cancelVoice, synthesizeVoice, synthesizeVoiceStream, voiceProviders, type VoiceAudioStream, type VoiceProviderDescriptor } from "../omni/voice-synthesis";
import { OMNI_VOICE_STREAM } from "../omni/omni-voice-provider";
import { omniVoiceSetting, parseVoiceChoice, setOmniVoiceSetting } from "../omni/voice-settings";
import { omniConfig } from "../omni/config";
import { omniAudit } from "../omni/store";
export const omniVoiceApi = new Hono();
function scope(c: Context): string {
  const actor = resolveActor(c);
  if (actor.kind !== "user") throw new VoiceError("forbidden", 403);
  const credential = actor.deviceId ?? createHash("sha256").update(getCookie(c, "prism_session") ?? "").digest("hex");
  return `${actor.email.toLowerCase()}:${actor.vaultId}:${credential}`;
}
async function body(c: Context): Promise<Record<string, unknown> | null> {
  const text = await readCapped(c.req.raw, 32 * 1024);
  try { const value = text === null ? null : JSON.parse(text); return value && typeof value === "object" && !Array.isArray(value) ? value : null; } catch { return null; }
}
/** The engine catalog plus the Omni voice setting and its fallback chain: everything the app needs, in one call. */
omniVoiceApi.get("/providers", async c => {
  c.header("Cache-Control", "no-store");
  return c.json({ ...(await voiceProviders()), omniVoice: omniVoiceSetting(omniConfig.ownerEmail()) });
});
omniVoiceApi.get("/setting", c => { c.header("Cache-Control", "no-store"); return c.json({ omniVoice: omniVoiceSetting(omniConfig.ownerEmail()) }); });
/**
 * "Omni voice is powered by…": `{engineID, voiceID}`, or `{engineID: null}` for the default. The owner
 * only, from a signed-in session or device, and never a request that marks itself as an agent's.
 */
omniVoiceApi.put("/setting", async c => {
  const owner = omniConfig.ownerEmail();
  const via = requestVia(c);
  const human = (via === "session" || via === "device") && (c.req.header("x-prism-action-origin") ?? "").toLowerCase() !== "agent";
  if (!human) {
    omniAudit({ actor: owner, via, action: "voice.setting", status: "refused", error: "human_origin_required" });
    return c.json({ error: "human_origin_required" }, 403);
  }
  const choice = parseVoiceChoice(await body(c));
  if (choice === undefined) return c.json({ error: "bad_request" }, 400);
  if (!setOmniVoiceSetting(owner, choice)) {
    omniAudit({ actor: owner, via, action: "voice.setting", status: "refused", error: "unknown_engine_or_voice" });
    return c.json({ error: "unknown_engine_or_voice" }, 400);
  }
  // The audit row names the engine and voice (configured ids, not content).
  omniAudit({ actor: owner, via, action: `voice.setting:${choice ? `${choice.engineID}/${choice.voiceID}` : "default"}`, status: "ok" });
  return c.json({ omniVoice: omniVoiceSetting(owner) });
});
omniVoiceApi.post("/synthesis", async c => {
  const startedAt = performance.now();
  const input = await body(c);
  if (!validVoiceRequest(input)) {
    recordVoiceOutcome(input?.providerID, "validation", 400, startedAt);
    return c.json({ error: "bad_request" }, 400);
  }
  const descriptor = voiceProviderDescriptor(input.providerID)!;
  const identity = scope(c);
  const retry = consumeRateLimit(`omni-voice:${identity}`, 30, 60_000);
  if (retry !== null) { recordVoiceOutcome(input.providerID, "admission", 429, startedAt); c.header("Retry-After", String(retry)); return c.json({ error: "rate_limited" }, 429); }
  try {
    return bufferedResponse(await synthesizeVoice(identity, input, c.req.raw.signal), descriptor);
  } catch (error) { const e = error instanceof VoiceError ? error : new VoiceError("voice_failed", 502); return c.json({ error: e.code }, e.status as 400); }
});
/** Same validation, scope, shared rate-limit bucket and errors as /synthesis; PCM when the provider streams, else /synthesis's exact MP3 response. */
omniVoiceApi.post("/synthesis/stream", async c => {
  const startedAt = performance.now();
  const input = await body(c);
  if (!validVoiceRequest(input)) {
    recordVoiceOutcome(input?.providerID, "validation", 400, startedAt, 0, { mode: "stream" });
    return c.json({ error: "bad_request" }, 400);
  }
  const descriptor = voiceProviderDescriptor(input.providerID)!;
  const identity = scope(c);
  const retry = consumeRateLimit(`omni-voice:${identity}`, 30, 60_000);
  if (retry !== null) { recordVoiceOutcome(input.providerID, "admission", 429, startedAt, 0, { mode: "stream" }); c.header("Retry-After", String(retry)); return c.json({ error: "rate_limited" }, 429); }
  try {
    const result = await synthesizeVoiceStream(identity, input, c.req.raw.signal);
    return result.kind === "buffered" ? bufferedResponse(result.audio, descriptor) : streamedResponse(result.stream, result.sampleRate);
  } catch (error) { const e = error instanceof VoiceError ? error : new VoiceError("voice_failed", 502); return c.json({ error: e.code }, e.status as 400); }
});
export function bufferedResponse(audio: Uint8Array, descriptor: VoiceProviderDescriptor): Response {
  return new Response(audio as BodyInit, { headers: { "Content-Type": descriptor.contentType, "Cache-Control": "no-store, private", "Content-Length": String(audio.byteLength), "X-Content-Type-Options": "nosniff" } });
}
/** pull awaits one next() at a time, which the provider stream requires. */
export function streamedResponse(stream: VoiceAudioStream, sampleRate: number): Response {
  const body = new ReadableStream<Uint8Array>({
    start(controller) { controller.enqueue(stream.first); },
    async pull(controller) {
      try {
        const chunk = await stream.next();
        if (chunk === null) controller.close(); else controller.enqueue(chunk);
      } catch (error) { controller.error(error); }
    },
    cancel() { stream.cancel(); },
  });
  return new Response(body, { headers: { "Content-Type": OMNI_VOICE_STREAM.contentType, "X-Audio-Sample-Rate": String(sampleRate), "Cache-Control": "no-store, private", "X-Content-Type-Options": "nosniff" } });
}
omniVoiceApi.delete("/synthesis/:requestID", async c => {
  const input = await body(c);
  if (!input || Object.keys(input).join(",") !== "sessionID" || typeof input.sessionID !== "string" || !VOICE_UUID.test(input.sessionID) || !VOICE_UUID.test(c.req.param("requestID"))) return c.json({ error: "bad_request" }, 400);
  cancelVoice(scope(c), input.sessionID, c.req.param("requestID"));
  return c.json({ ok: true });
});

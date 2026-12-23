/**
 * Measures the Studio Omni voice through the real provider. Synthetic text only; prints numbers only.
 * Run: OMNI_TTS_OMNI_VOICE_URL=... OMNI_TTS_OMNI_VOICE_TOKEN=... node --import tsx apps/server/scripts/measure-omni-voice.ts
 * Duration: MP3 bytes at 64 kbps (the provider does not expose headers). One calibration request reads
 * X-Audio-Duration-Ms directly and prints the estimate/actual ratio.
 */
import { randomUUID } from "node:crypto";
import { createOmniVoiceProvider } from "../src/omni/omni-voice-provider";

const URL_BASE = process.env.OMNI_TTS_OMNI_VOICE_URL;
const token = process.env.OMNI_TTS_OMNI_VOICE_TOKEN;
if (!URL_BASE || !token) { console.error("usage: OMNI_TTS_OMNI_VOICE_URL=https://<studio-host>.<tailnet>.ts.net/tts OMNI_TTS_OMNI_VOICE_TOKEN=... node --import tsx apps/server/scripts/measure-omni-voice.ts"); process.exit(2); }
const provider = createOmniVoiceProvider({ url: URL_BASE, token });
const RUNS = 3;
const FIRST_PASSAGE = "Okay, I looked at your calendar,";
const SENTENCES = [
  "You have three meetings tomorrow, and the first one starts at nine.",
  "The second is a review with the design team around noon.",
  "After that, your afternoon is mostly open, which is a good time for focused work.",
  "I would suggest moving the planning call to Thursday morning.",
  "Let me know if you want me to draft the reschedule note.",
];
const median = (xs: number[]) => { const s = [...xs].sort((a, b) => a - b); return s[Math.floor(s.length / 2)]!; };
const durationMs = (bytes: number) => bytes * 8 / 64_000 * 1000;
async function render(text: string) {
  const start = performance.now();
  const audio = await provider.synthesize({ sessionID: randomUUID(), requestID: randomUUID(), providerID: "omni-voice", voiceID: "tara", text }, new AbortController().signal);
  return { ms: performance.now() - start, bytes: audio.byteLength };
}
const r = (n: number) => Math.round(n);

async function main() {
  console.log("available", await provider.available());
  await render("Warm up."); // exclude the cold start from the medians
  console.log("first_passage_chars", FIRST_PASSAGE.length);
  const first: number[] = [];
  for (let i = 0; i < RUNS; i++) first.push((await render(FIRST_PASSAGE)).ms);
  console.log("first_passage_ms_runs", first.map(r).join(","), "median", r(median(first)));

  const ms: number[][] = SENTENCES.map(() => []);
  const dur: number[][] = SENTENCES.map(() => []);
  for (let run = 0; run < RUNS; run++) {
    for (let i = 0; i < SENTENCES.length; i++) {
      const out = await render(SENTENCES[i]!);
      ms[i]!.push(out.ms); dur[i]!.push(durationMs(out.bytes));
    }
  }
  const renderMed = ms.map(median), durMed = dur.map(median);
  SENTENCES.forEach((s, i) => console.log(`sentence${i + 1} chars ${s.length} render_ms ${r(renderMed[i]!)} audio_ms_est ${r(durMed[i]!)}`));
  const serial = renderMed.slice(1).map(x => x);
  const look = renderMed.slice(1).map((x, i) => Math.max(0, x - durMed[i]!));
  console.log("gap_ms_serial_per_boundary", serial.map(r).join(","), "max", r(Math.max(...serial)), "mean", r(serial.reduce((a, b) => a + b, 0) / serial.length));
  console.log("gap_ms_lookahead1_per_boundary", look.map(r).join(","), "max", r(Math.max(...look)), "mean", r(look.reduce((a, b) => a + b, 0) / look.length));
  console.log("render_to_audio_ratio", (renderMed.reduce((a, b) => a + b, 0) / durMed.reduce((a, b) => a + b, 0)).toFixed(3));

  const res = await fetch(`${URL_BASE}/v1/audio/speech`, {
    method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
    body: JSON.stringify({ input: SENTENCES[0], voice: "tara", response_format: "mp3" }),
  });
  if (!res.ok) throw new Error("calibration failed");
  const header = Number(res.headers.get("x-audio-duration-ms"));
  const bytes = (await res.arrayBuffer()).byteLength;
  console.log("calibration header_ms", Number.isFinite(header) && header > 0 ? header : "absent", "estimate_ms", r(durationMs(bytes)), "bytes", bytes);
}
main().catch(e => { console.error("failed", (e as { code?: string }).code ?? "error"); process.exit(1); });

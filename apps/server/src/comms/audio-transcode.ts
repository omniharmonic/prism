// Playable audio for the Comms apps (owner-testing round 4: "I can't play voice messages anywhere").
//
// AVFoundation (AVAudioPlayer / AVPlayer on macOS and iOS) cannot decode Ogg/Opus — what WhatsApp,
// Telegram and Signal send voice notes as — nor AMR or WebM audio. `GET /api/comms/media/:token
// ?format=m4a` asks for a playable rendition: the server reads the original (bounded), and when its
// BYTES are one of those containers it transcodes them to AAC in an .m4a with ffmpeg; anything
// already playable (AAC/MP4, MP3, CAF, WAV, AIFF, FLAC) is answered unchanged.
//
// SAFETY: see ffmpeg.ts (argument vector, private files, wall clock then SIGKILL, no network
// protocols). Here: an input cap (AUDIO_MAX_INPUT_BYTES), a duration cap (-t), an output cap and at
// most MAX_CONCURRENT at once; identical requests share one run. Results are cached on disk beside the
// media cache (`comms-audio-cache/`).
//
// Config: COMMS_FFMPEG_PATH, COMMS_AUDIO_CACHE_DIR, COMMS_AUDIO_CACHE_MAX_BYTES.
import { stat, writeFile } from "node:fs/promises";
import { FFMPEG_SAFE_ARGS, ffmpegPath, limiter, RenditionCache, runFfmpeg, TranscodeError } from "./ffmpeg";

export { ffmpegPath, setFfmpegPathForTests, TranscodeError } from "./ffmpeg";

export const AUDIO_MAX_INPUT_BYTES = 25 * 1024 * 1024;
const OUTPUT_MAX_BYTES = 50 * 1024 * 1024;
export const TRANSCODE_TIMEOUT_MS = 60_000;
const MAX_DURATION_S = 2 * 60 * 60;
const MAX_CONCURRENT = 2;

/** What the bytes are, for this decision only (null = not an audio container we know). */
export function sniffAudio(b: Uint8Array): string | null {
  const s = (o: number, t: string) => b.length >= o + t.length && [...t].every((ch, i) => b[o + i] === ch.charCodeAt(0));
  if (s(0, "OggS")) return "audio/ogg";
  if (s(0, "#!AMR-WB")) return "audio/amr-wb";
  if (s(0, "#!AMR")) return "audio/amr";
  if (b.length >= 4 && b[0] === 0x1a && b[1] === 0x45 && b[2] === 0xdf && b[3] === 0xa3) return "audio/webm";
  if (s(4, "ftyp")) return "audio/mp4";
  if (s(0, "caff")) return "audio/x-caf";
  if (s(0, "RIFF") && s(8, "WAVE")) return "audio/wav";
  if (s(0, "FORM") && (s(8, "AIFF") || s(8, "AIFC"))) return "audio/aiff";
  if (s(0, "fLaC")) return "audio/flac";
  if (s(0, "ID3") || (b.length >= 2 && b[0] === 0xff && (b[1]! & 0xe0) === 0xe0)) return "audio/mpeg";
  return null;
}

const UNPLAYABLE = new Set(["audio/ogg", "audio/opus", "application/ogg", "audio/amr", "audio/amr-wb", "audio/3gpp", "audio/3gpp2", "audio/webm", "video/webm", "audio/x-matroska"]);
/** Does this audio need a playable rendition on Apple platforms? The sniffed type wins over the declared one. */
export function needsTranscode(bytes: Uint8Array, declared: string | null): boolean {
  const sniffed = sniffAudio(bytes);
  if (sniffed) return UNPLAYABLE.has(sniffed);
  const base = (declared ?? "").split(";")[0]!.trim().toLowerCase();
  return UNPLAYABLE.has(base);
}

// ── transcoding ───────────────────────────────────────────────────────────────
const cache = new RenditionCache({ name: "comms-audio-cache", env: "COMMS_AUDIO_CACHE", ext: ".m4a", version: "m4a:v1", defaultMaxBytes: 256 * 1024 * 1024 });
/** The cached rendition's file for a media identity (an mxc / BlueBubbles ref). */
export const cachedPathFor = (identity: string): string => cache.pathFor(identity);
/** The cached rendition, if any. */
export const cachedRendition = (identity: string): Promise<Buffer | null> => cache.get(identity);

const slot = limiter(MAX_CONCURRENT, 16);
const inflight = new Map<string, Promise<Buffer>>();
export const transcodeStats = { runs: 0 };

/**
 * The AAC/.m4a rendition of `input` (cached under `identity`). Throws TranscodeError. Identical
 * concurrent requests share one ffmpeg run.
 */
export function transcodeToM4a(identity: string, input: Uint8Array, opts: { timeoutMs?: number } = {}): Promise<Buffer> {
  const known = inflight.get(identity);
  if (known) return known;
  const p = (async () => {
    const cached = await cachedRendition(identity);
    if (cached) return cached;
    if (input.byteLength > AUDIO_MAX_INPUT_BYTES) throw new TranscodeError("too_large");
    const bin = ffmpegPath();
    if (!bin) throw new TranscodeError("unavailable");
    return slot(() => cache.fill(identity, async (src, out) => {
      await writeFile(src, input, { mode: 0o600 });
      transcodeStats.runs++;
      await runFfmpeg(bin, [
        ...FFMPEG_SAFE_ARGS,
        "-i", src, "-t", String(MAX_DURATION_S), "-vn", "-sn", "-dn", "-map_metadata", "-1",
        "-c:a", "aac", "-b:a", "64k", "-ac", "1", "-movflags", "+faststart", "-fs", String(OUTPUT_MAX_BYTES),
        "-f", "ipod", "-y", out,
      ], opts.timeoutMs ?? TRANSCODE_TIMEOUT_MS);
      const st = await stat(out);
      if (!st.isFile() || st.size === 0 || st.size >= OUTPUT_MAX_BYTES) throw new TranscodeError("failed");
    }));
  })().finally(() => inflight.delete(identity));
  inflight.set(identity, p);
  return p;
}

/** Tests: empty the cache directory. */
export const _clearAudioCacheForTests = (): Promise<void> => cache.clear();

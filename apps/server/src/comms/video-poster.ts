// Video previews for the Comms apps: a THUMBNAIL token whose source is a movie answers a JPEG of the
// movie's first frame. Neither source makes one (Synapse thumbnails images only; BlueBubbles resizes
// images only and sends the whole movie), so every video bubble was a blank tile.
//
// The movie is streamed to a private file (never held in memory), ffmpeg decodes one frame, turned
// upright as the phone marked it, and the picture is cached on disk (`comms-poster-cache/`).
//
// SAFETY: as ffmpeg.ts, plus: the demuxer is fixed by the file's own first bytes (so a playlist or any
// other format is never opened), a pixel cap, an input cap and a download deadline, at most
// MAX_CONCURRENT at once, identical requests share one run, and failures are remembered for a while, so
// scrolling past a movie that gives no picture does not download it again and again.
//
// Config: COMMS_FFMPEG_PATH, COMMS_POSTER_CACHE_DIR, COMMS_POSTER_CACHE_MAX_BYTES.
import { open, stat } from "node:fs/promises";
import { sniffAttachment } from "../media/sniff-file";
import { FFMPEG_SAFE_ARGS, ffmpegPath, limiter, RenditionCache, runFfmpeg, TranscodeError } from "./ffmpeg";
import type { Thumb } from "./media";

/** Enough of a file to tell a movie by. */
export const PROBE_BYTES = 4096;
const MAX_CONCURRENT = 2;
const MAX_WAITING = 64;
const IDLE_TIMEOUT_MS = 30_000;
const DOWNLOAD_TIMEOUT_MS = 3 * 60_000;
const OUTPUT_MAX_BYTES = 4 * 1024 * 1024;
/** Above 8K. */
const MAX_PIXELS = 40_000_000;

/** `maxInputBytes` is what the route streams at most (MEDIA_MAX_BYTES): a movie the app can play gets a picture. */
const LIMITS = { maxInputBytes: 200 * 1024 * 1024, timeoutMs: 20_000 };
let limits = LIMITS;
/** Tests: lower the input cap or the ffmpeg wall clock; null restores them. */
export function setPosterLimitsForTests(over: Partial<typeof LIMITS> | null): void {
  limits = { ...LIMITS, ...over };
}

/** ffmpeg's demuxer for each movie type `sniffAttachment` knows. */
const DEMUXER: Record<string, string> = { "video/mp4": "mov", "video/quicktime": "mov", "video/webm": "matroska" };
export const isVideo = (sniffed: string | null): boolean => sniffed !== null && Object.hasOwn(DEMUXER, sniffed);

// ── failures ───────────────────────────────────────────────────────────────────
const MINUTE = 60_000;
/** Why there is no picture, and for how long that is taken as the answer (0 = ask again at once). */
const REMEMBER_MS = {
  /** The source is not a movie / could not be told: the thumbnail's own error stands. */
  not_video: 10 * MINUTE,
  unknown: MINUTE,
  /** A movie, but: */
  failed: 6 * 60 * MINUTE,
  too_large: 6 * 60 * MINUTE,
  timeout: 10 * MINUTE,
  gone: 10 * MINUTE,
  upstream: MINUTE,
  internal: MINUTE,
  unavailable: 0,
  busy: 0,
};
export class PosterError extends Error {
  constructor(readonly code: keyof typeof REMEMBER_MS) {
    super(`poster ${code}`);
  }
  /** Is the source known to be a movie? */
  get video(): boolean {
    return this.code !== "not_video" && this.code !== "unknown";
  }
}

const MAX_REMEMBERED = 5000;
const failures = new Map<string, { error: PosterError; until: number }>();
let now: () => number = Date.now;
/** Tests: the clock failures are remembered by; null restores the real one. */
export function setPosterClockForTests(fn: (() => number) | null): void {
  now = fn ?? Date.now;
}
/** The remembered reason this media has no picture, if it still holds. */
export function posterFailure(ref: string): PosterError | null {
  const f = failures.get(ref);
  if (!f) return null;
  if (f.until > now()) return f.error;
  failures.delete(ref);
  return null;
}
function remember(ref: string, error: PosterError): void {
  const ms = REMEMBER_MS[error.code];
  if (!ms) return;
  failures.delete(ref);
  failures.set(ref, { error, until: now() + ms });
  if (failures.size > MAX_REMEMBERED) failures.delete(failures.keys().next().value!);
}

// ── the picture ────────────────────────────────────────────────────────────────
const cache = new RenditionCache({ name: "comms-poster-cache", env: "COMMS_POSTER_CACHE", ext: ".jpg", version: "poster:v1", defaultMaxBytes: 128 * 1024 * 1024 });
const identityOf = (ref: string, t: Thumb): string => `${t.w}x${t.h}:${ref}`;
export const posterPathFor = (ref: string, t: Thumb): string => cache.pathFor(identityOf(ref, t));
/** The picture made earlier, if any. */
export const cachedPoster = (ref: string, t: Thumb): Promise<Buffer | null> => cache.get(identityOf(ref, t));

/** The original movie, opened: its body, its declared length, and how to drop it. */
export type PosterSource = { body: ReadableStream<Uint8Array>; length: number | null; abort: () => void };

/** Stream the movie to `path` (0600), capped and with deadlines. */
async function spool(src: PosterSource, path: string): Promise<void> {
  const reader = src.body.getReader();
  let complete = false;
  try {
    if (src.length !== null && src.length > limits.maxInputBytes) throw new PosterError("too_large");
    const file = await open(path, "wx", 0o600);
    try {
      const deadline = Date.now() + DOWNLOAD_TIMEOUT_MS;
      let have = 0;
      for (;;) {
        let timer: NodeJS.Timeout | undefined;
        const next = await Promise.race([
          reader.read(),
          new Promise<never>((_, rej) => { timer = setTimeout(() => rej(new PosterError("timeout")), Math.max(0, Math.min(IDLE_TIMEOUT_MS, deadline - Date.now()))); }),
        ]).catch((e: unknown) => { throw e instanceof PosterError ? e : new PosterError("upstream"); }).finally(() => clearTimeout(timer));
        if (next.done) break;
        have += next.value.byteLength;
        if (have > limits.maxInputBytes) throw new PosterError("too_large");
        await file.writeFile(next.value);
      }
    } finally {
      await file.close();
    }
    complete = true;
  } finally {
    if (!complete) {
      src.abort();
      reader.cancel().catch(() => {});
    }
  }
}

async function demuxerOf(path: string): Promise<string> {
  const file = await open(path, "r");
  try {
    const { buffer, bytesRead } = await file.read(Buffer.alloc(PROBE_BYTES), 0, PROBE_BYTES, 0);
    const type = sniffAttachment(buffer.subarray(0, bytesRead));
    if (!isVideo(type)) throw new PosterError("failed");
    return DEMUXER[type!]!;
  } finally {
    await file.close();
  }
}

const slot = limiter(MAX_CONCURRENT, MAX_WAITING);
const inflight = new Map<string, Promise<Buffer>>();
export const posterStats = { runs: 0 };

/**
 * A JPEG of the movie's first frame, upright, no larger than `t` and never enlarged. `check` may throw a
 * PosterError saying the source is no movie (it never waits behind other movies), `source` opens the
 * original; both are only called when a picture has to be made. Throws PosterError.
 */
export function videoPoster(ref: string, t: Thumb, check: () => Promise<void>, source: () => Promise<PosterSource>): Promise<Buffer> {
  const identity = identityOf(ref, t);
  const running = inflight.get(identity);
  if (running) return running;
  const p = (async () => {
    const cached = await cache.get(identity);
    if (cached) return cached;
    const failed = posterFailure(ref);
    if (failed) throw failed;
    const bin = ffmpegPath();
    if (!bin) throw new PosterError("unavailable");
    await check();
    return slot(() => cache.fill(identity, async (input, out) => {
      await spool(await source(), input);
      const demuxer = await demuxerOf(input);
      posterStats.runs++;
      // ffmpeg turns the frame upright before these filters; square pixels, then fit inside the box.
      const fit = `scale=w='trunc(iw*sar)':h=ih,setsar=1,scale=w='min(${t.w},iw)':h='min(${t.h},ih)':force_original_aspect_ratio=decrease`;
      await runFfmpeg(bin, [
        ...FFMPEG_SAFE_ARGS,
        "-max_pixels", String(MAX_PIXELS), "-threads", "2", "-f", demuxer, "-i", input,
        "-map", "0:v:0", "-an", "-sn", "-dn", "-map_metadata", "-1", "-frames:v", "1", "-vf", fit,
        "-c:v", "mjpeg", "-pix_fmt", "yuvj420p", "-q:v", "4", "-fs", String(OUTPUT_MAX_BYTES),
        "-f", "image2", "-update", "1", "-y", out,
      ], limits.timeoutMs);
      const st = await stat(out);
      if (!st.isFile() || st.size === 0 || st.size >= OUTPUT_MAX_BYTES) throw new PosterError("failed");
    }));
  })().catch((e: unknown) => {
    const error = e instanceof PosterError ? e : new PosterError(e instanceof TranscodeError ? e.code : "internal");
    remember(ref, error);
    if (error.video && error.code !== "gone") console.warn(`[comms-media] video preview ${error.code}`);
    throw error;
  }).finally(() => inflight.delete(identity));
  inflight.set(identity, p);
  return p;
}

/** Tests: forget every picture and failure. */
export async function _resetPostersForTests(): Promise<void> {
  failures.clear();
  await cache.clear();
}

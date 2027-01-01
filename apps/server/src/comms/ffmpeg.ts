// What the Comms media renditions share (audio-transcode.ts: playable audio; video-poster.ts: video
// previews): finding ffmpeg, running it, limiting how many run at once, and a private disk cache.
//
// SAFETY: ffmpeg is spawned with an argument vector (never a shell) and a wall clock (then SIGKILL);
// callers add `FFMPEG_SAFE_ARGS` (`-nostdin`, no network protocols), an input cap and an output cap,
// and only hand it files the server wrote itself. Caches are 0700/0600 with SHA-256 names (no media id
// on disk) and LRU-capped.
//
// Config: COMMS_FFMPEG_PATH (default: /opt/homebrew/bin/ffmpeg, /usr/local/bin/ffmpeg,
// /usr/bin/ffmpeg, then the first `ffmpeg` on PATH).
import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { accessSync, constants, chmodSync, mkdirSync, readdirSync, statSync, unlinkSync, utimesSync } from "node:fs";
import { readFile, rename, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { config } from "../config";

export class TranscodeError extends Error {
  constructor(readonly code: "unavailable" | "too_large" | "failed" | "timeout" | "busy") {
    super(`transcode ${code}`);
  }
}

// ── the program ────────────────────────────────────────────────────────────────
let ffmpegOverride: string | null | undefined;
/** Tests: force a path (or null = "not installed"); undefined restores discovery. */
export function setFfmpegPathForTests(p: string | null | undefined): void {
  ffmpegOverride = p;
}
const executable = (p: string): boolean => {
  try {
    accessSync(p, constants.X_OK);
    return statSync(p).isFile();
  } catch {
    return false;
  }
};
export function ffmpegPath(): string | null {
  if (ffmpegOverride !== undefined) return ffmpegOverride;
  const env = (process.env.COMMS_FFMPEG_PATH ?? "").trim();
  if (env) return executable(env) ? env : null;
  for (const p of ["/opt/homebrew/bin/ffmpeg", "/usr/local/bin/ffmpeg", "/usr/bin/ffmpeg"]) if (executable(p)) return p;
  for (const dir of (process.env.PATH ?? "").split(delimiter)) if (dir && executable(join(dir, "ffmpeg"))) return join(dir, "ffmpeg");
  return null;
}

/** First arguments of every run: no stdin, quiet, and no protocol but local files. */
export const FFMPEG_SAFE_ARGS = ["-nostdin", "-hide_banner", "-loglevel", "error", "-protocol_whitelist", "file"];

export function runFfmpeg(bin: string, args: string[], timeoutMs: number): Promise<void> {
  return new Promise((resolveRun, reject) => {
    const child = spawn(bin, args, { stdio: ["ignore", "ignore", "pipe"], shell: false, env: { PATH: "/usr/bin:/bin" } });
    let done = false;
    const finish = (err: TranscodeError | null) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (err) reject(err); else resolveRun();
    };
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      finish(new TranscodeError("timeout"));
    }, timeoutMs);
    child.stderr.on("data", () => { /* drained, never logged (could quote metadata) */ });
    child.on("error", () => finish(new TranscodeError("unavailable")));
    child.on("close", (code) => finish(code === 0 ? null : new TranscodeError("failed")));
  });
}

/** At most `max` jobs at once; `maxWaiting` more wait their turn, the rest are refused ("busy"). */
export function limiter(max: number, maxWaiting: number): <T>(fn: () => Promise<T>) => Promise<T> {
  let active = 0;
  const waiters: Array<() => void> = [];
  return async (fn) => {
    if (active >= max) {
      if (waiters.length >= maxWaiting) throw new TranscodeError("busy");
      await new Promise<void>((r) => waiters.push(r)); // the finishing job hands over its place
    } else active++;
    try {
      return await fn();
    } finally {
      const next = waiters.shift();
      if (next) next(); else active--;
    }
  };
}

// ── the disk cache ─────────────────────────────────────────────────────────────
/** A working file this old was left behind by a process that died. */
const STALE_TEMP_MS = 60 * 60_000;

/** One kind of rendition on disk. `name`: its directory beside the media cache; `env`: its `<env>_DIR` and `<env>_MAX_BYTES`. */
export class RenditionCache {
  constructor(private readonly o: { name: string; env: string; ext: string; version: string; defaultMaxBytes: number }) {}

  dir(): string {
    const env = (process.env[`${this.o.env}_DIR`] ?? "").trim();
    if (env) return resolve(env);
    if (process.env.MEDIA_CACHE_DIR) return join(dirname(resolve(process.env.MEDIA_CACHE_DIR)), this.o.name);
    if (config.dbPath === ":memory:") return join(tmpdir(), `prism-${this.o.name}-${process.pid}`);
    return join(dirname(resolve(config.dbPath)), this.o.name);
  }

  private maxBytes(): number {
    const v = Number(process.env[`${this.o.env}_MAX_BYTES`]);
    return Number.isFinite(v) && v > 0 ? v : this.o.defaultMaxBytes;
  }

  /** The cached rendition's file for a media identity (an mxc / BlueBubbles ref). */
  pathFor(identity: string): string {
    return join(this.dir(), `${createHash("sha256").update(`${this.o.version}:${identity}`).digest("hex")}${this.o.ext}`);
  }

  /** The cached rendition, if any (touched: LRU). */
  async get(identity: string): Promise<Buffer | null> {
    const p = this.pathFor(identity);
    try {
      const b = await readFile(p);
      const t = new Date();
      try { utimesSync(p, t, t); } catch { /* fine */ }
      return b;
    } catch {
      return null;
    }
  }

  /** Run `make` with two private working paths (always removed), then keep what it wrote to `out`. */
  async fill(identity: string, make: (src: string, out: string) => Promise<void>): Promise<Buffer> {
    const dir = this.dir();
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    try { chmodSync(dir, 0o700); } catch { /* best effort */ }
    const id = randomUUID();
    const src = join(dir, `in-${id}.bin`);
    const out = join(dir, `out-${id}${this.o.ext}`);
    try {
      await make(src, out);
      try { chmodSync(out, 0o600); } catch { /* best effort */ }
      const final = this.pathFor(identity);
      await rename(out, final);
      this.prune(dir);
      return await readFile(final);
    } finally {
      await rm(src, { force: true });
      await rm(out, { force: true });
    }
  }

  private prune(dir: string): void {
    try {
      const all = readdirSync(dir).flatMap((f) => {
        try {
          const st = statSync(join(dir, f));
          return [{ f, size: st.size, at: st.mtimeMs }];
        } catch { return []; /* raced */ }
      });
      const working = (f: string) => f.startsWith("in-") || f.startsWith("out-");
      for (const x of all) if (working(x.f) && x.at < Date.now() - STALE_TEMP_MS) try { unlinkSync(join(dir, x.f)); } catch { /* raced */ }
      const files = all.filter((x) => x.f.endsWith(this.o.ext) && !working(x.f)).sort((a, b) => a.at - b.at);
      let total = files.reduce((n, x) => n + x.size, 0);
      for (const x of files) {
        if (total <= this.maxBytes()) break;
        try { unlinkSync(join(dir, x.f)); total -= x.size; } catch { /* raced */ }
      }
    } catch { /* nothing to prune */ }
  }

  /** Tests: empty the cache directory. */
  async clear(): Promise<void> {
    await rm(this.dir(), { recursive: true, force: true });
  }
}

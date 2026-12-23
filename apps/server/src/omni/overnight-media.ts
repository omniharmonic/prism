/**
 * Omni's overnight renders: Media Studio runs heavy models (and anything Omni queues for tonight) overnight, when
 * nobody is around to save the result. Every few minutes this asks Media Studio for Omni's finished overnight jobs
 * (`GET <studio>/api/omni/overnight`, the last 48 hours) and saves each file into the vault exactly as
 * `omni_save_media` would (`importOmniMedia`: an `Omni/Media/` note with the file attached).
 *
 * Idempotent: `importOmniMedia` returns the earlier save for a job id it has seen, without fetching again, so asking
 * about the same jobs on every pass costs one small database read each. A job with several files saves each one under
 * `<job id>-<n>`. Studio is reached at the first `OMNI_MEDIA_ORIGINS` origin; with none set the loop never starts.
 */
import { omniConfig } from "./config";
import { importOmniMedia, MediaImportError, type MediaImportDeps } from "./media-import";

export const OVERNIGHT_EVERY_MS = 5 * 60_000;
const LIST_TIMEOUT_MS = 30_000;
const MAX_LIST_BYTES = 1024 * 1024;
const TITLE_CHARS = 60;

export interface OvernightJob {
  job_id: string;
  urls: string[];
  prompt?: string;
  model?: string;
  model_label?: string;
  kind?: string;
}
export interface OvernightResult { saved: number; failed: number; }

/** A short one-line title: the prompt's start, else "<model> <kind>". */
export function overnightTitle(job: OvernightJob): string {
  const prompt = (job.prompt ?? "").replace(/\s+/g, " ").trim();
  if (prompt) return prompt.length > TITLE_CHARS ? `${prompt.slice(0, TITLE_CHARS).trimEnd()}…` : prompt;
  return `${job.model_label || job.model || "Media Studio"} ${job.kind || "render"}`.trim();
}

function validJob(j: unknown): j is OvernightJob {
  const o = j as OvernightJob | null;
  return !!o && typeof o.job_id === "string" && /^[A-Za-z0-9._:-]{1,100}$/.test(o.job_id)
    && Array.isArray(o.urls) && o.urls.length > 0 && o.urls.length <= 20 && o.urls.every((u) => typeof u === "string");
}

/** Omni's finished overnight jobs from Media Studio; throws on an unreachable or malformed answer. */
async function listOvernight(origin: string, deps: MediaImportDeps): Promise<OvernightJob[]> {
  const doFetch = deps.fetch ?? ((u: string, i: RequestInit) => globalThis.fetch(u, i));
  const res = await doFetch(`${origin}/api/omni/overnight`, {
    redirect: "manual", signal: AbortSignal.timeout(LIST_TIMEOUT_MS), headers: { accept: "application/json" },
  });
  if (res.status !== 200) {
    void res.body?.cancel().catch(() => {});
    throw new Error(`Media Studio answered ${res.status}`);
  }
  const text = await res.text();
  if (text.length > MAX_LIST_BYTES) throw new Error("Media Studio's overnight list is too large");
  const body = JSON.parse(text) as { jobs?: unknown };
  if (!Array.isArray(body?.jobs)) throw new Error("Media Studio's overnight list has no jobs");
  return body.jobs.filter(validJob);
}

/** One pass: save every file of every listed job (already-saved ones answer from the import table). */
export async function saveOvernightOnce(deps: MediaImportDeps = {}): Promise<OvernightResult> {
  const origin = omniConfig.mediaOrigins()[0];
  const out: OvernightResult = { saved: 0, failed: 0 };
  if (!origin) return out;
  let list: OvernightJob[];
  try {
    list = await listOvernight(origin, deps);
  } catch (e) {
    console.error(`[omni] overnight media: couldn't list Media Studio's overnight jobs (${(e as Error)?.message})`);
    return out;
  }
  for (const job of list) {
    for (const [i, url] of job.urls.entries()) {
      const jobId = job.urls.length === 1 ? job.job_id : `${job.job_id}-${i}`;
      try {
        await importOmniMedia({ sourceUrl: url, title: overnightTitle(job), prompt: job.prompt, model: job.model, jobId }, deps);
        out.saved++;
      } catch (e) {
        out.failed++;
        const why = e instanceof MediaImportError ? `${e.code}: ${e.message}` : (e as Error)?.message;
        console.error(`[omni] overnight media: job ${jobId} not saved (${why}); it is tried again on the next pass`);
      }
    }
  }
  return out;
}

let timer: ReturnType<typeof setInterval> | null = null;
let running = false;

/** Start the loop (no-op without a Media Studio origin). Returns whether it runs. */
export function startOvernightMedia(): boolean {
  if (timer) return true;
  if (!omniConfig.mediaOrigins().length) return false;
  const pass = (): void => {
    if (running) return;
    running = true;
    void saveOvernightOnce().catch(() => console.error("[omni] overnight media pass failed")).finally(() => { running = false; });
  };
  timer = setInterval(pass, OVERNIGHT_EVERY_MS);
  timer.unref();
  return true;
}

export function stopOvernightMediaForTests(): void {
  if (timer) { clearInterval(timer); timer = null; }
}

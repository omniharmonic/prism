/**
 * Running a turn: the gateway posts the person's message to Hermes' streamed chat
 * route, normalises the stream (stream.ts), persists every non-delta event with a
 * per-thread seq (replay with `?after=`), derives record cards from the agent's
 * successful writes (records.ts), and ends the turn with exactly one `result` + a
 * `status` event. One active turn per thread (a second POST → 409 + the running turn).
 *
 * What a tool really did is read from the row Hermes stores for it (its stream has no
 * failure flag): right after a write tool completes, so the card appears while the turn
 * runs, and again from `run.completed`. A write is carded only once its row says it worked.
 *
 * The turn outlives the HTTP request that started it: the app may close, reopen and
 * re-attach with `?after=<seq>`. A server restart ends running turns as `interrupted`
 * (sweepRunningTurns at boot); Hermes keeps whatever it already wrote to the session.
 */
import { hermes, HermesError, type ModelChoice } from "./hermes-client";
import { HermesNormalizer, toolRowsOf, type OmniEvent, type ToolRow, type WriteSignal } from "./stream";
import { cardForWrite, watchPendingCreates, buildCard, type PendingCreate } from "./records";
import { activeTurn, appendEvent, bumpUnread, claimTurn, endTurn, getThread, lastTurn, markThreadModelLocked, omniAudit, saveCard, setThreadState, setTurnRun, touchThread, type ThreadState, type TurnRow } from "./store";
import { publishNotice, publishThread, pushOmni } from "./bus";
import { approvalView, closeApproval, getApproval, listApprovals, pendingTurnCommands } from "./approvals";
import { omniConfig } from "./config";
import { readsImages, reportRuntimeMismatch, runtimeForTurn, runtimeOf, tuningOptions } from "./models";
import { accessSettled, markChat, mustNotRead, watchTurn, watching } from "./model-access";
import { AutoRefused, autoConfigured, configuredRoutes, decideAuto, isAuto, privateRoute } from "./auto-model";
import { forgetLeftOut, judgeTurn } from "./left-out";

interface Live {
  ac: AbortController;
  runId: string | null;
  cancelled: boolean;
  done: Promise<void>;
}
const live = new Map<string, Live>();
/** Stop requests still being retried, by turn (they outlive the turn's own entry). */
const stopping = new Map<string, Promise<void>>();
/** The message Hermes receives: the person's text, then referenced note ids as data. */
export const withNotes = (text: string, ids: string[]): string => (ids.length ? `${text}\n\n[Prism notes referenced (read them with your Prism tools): ${ids.join(", ")}]` : text);
/** The line `withNotes` appends: ids for Hermes, not words. Dropped wherever the message is shown or searched. */
const NOTES_SUFFIX = /\n*\[Prism notes referenced \(read them with your Prism tools\): [^\]\n]*\]\s*$/;
export const stripNotes = (text: string): string => text.replace(NOTES_SUFFIX, "");
export const liveTurnCount = (): number => live.size;

/** Emit one event to the thread: persisted (with seq) unless it is a live-only delta. */
export function emit(threadId: string, turnId: string | null, event: OmniEvent): number | undefined {
  if (event.t === "text_delta") {
    publishThread(threadId, { turnId, event });
    return undefined;
  }
  const seq = appendEvent(threadId, turnId, event as unknown as Record<string, unknown>, omniConfig.eventsPerThread());
  publishThread(threadId, { seq, turnId, event });
  return seq;
}

/** Listeners told when a turn in a thread has ended (done, error, cancelled, interrupted at boot). A listener
 *  never affects the turn: its failure is logged. Registry rather than an import, so cards can hook in without a cycle. */
type TurnEndedListener = (threadId: string, status: string) => void;
const turnEndedListeners: TurnEndedListener[] = [];
export function onTurnEnded(fn: TurnEndedListener): void {
  turnEndedListeners.push(fn);
}
export function notifyTurnEnded(threadId: string, status: string): void {
  for (const fn of turnEndedListeners) {
    try {
      fn(threadId, status);
    } catch (e) {
      console.error("omni: turn-ended listener failed", threadId, e);
    }
  }
}

/** Turns asked from the watch, which shows the answer itself (`X-Prism-Watch: reply`). */
const askedOnWatch = new Set<string>();
export function answerShowsOnWatch(turnId: string): void {
  if (live.has(turnId)) askedOnWatch.add(turnId);
}
/**
 * The phone's notification would land on top of the answer the watch is showing. So it waits: a watch
 * that shows the answer marks the thread read, and then nothing is sent. No read in time (the app was
 * closed, the phone lost its connection) = the notification goes out as always.
 */
function pushUnlessRead(threadId: string, push: () => void): void {
  setTimeout(() => {
    const t = getThread(threadId);
    if (t?.unread) push();
  }, omniConfig.watchPushHoldMs()).unref();
}

/** Drafts proposed by a turn asked from the watch: it shows them with the answer, so their push waits for the turn's end, then like the answer's. */
const heldDrafts = new Map<string, Array<() => void>>();
/** Announce a draft. Never for a paused tool call: its turn can't end before the owner decides. */
export function announceDraft(threadId: string | null, approvalId: string, push: () => void): void {
  const turnId = threadId ? activeTurn(threadId)?.id : undefined;
  if (!turnId || !askedOnWatch.has(turnId)) return push();
  const stillWaiting = () => { if (getApproval(omniConfig.ownerEmail(), approvalId)?.status === "pending") push(); };
  heldDrafts.set(turnId, [...(heldDrafts.get(turnId) ?? []), stillWaiting]);
}

export type StartTurn = { turn: TurnRow } | { active: TurnRow } | { replay: TurnRow };

/** Claim + start a turn in the background. `images`: the turn's attached pictures as `data:` URLs (omni/uploads.ts). */
/** A message its model refused to answer, kept (in memory only) so the owner can have the local model take it. */
interface RefusedTurn { turnId: string; message: string; images: string[]; by: ModelChoice }
const refused = new Map<string, RefusedTurn>();
const MAX_REFUSED = 50;

/** The offer under a refused message: the model private conversations stay on, unless it is the one that refused. */
export function retryFor(threadId: string): (ModelChoice & { turnId: string }) | null {
  const r = refused.get(threadId);
  const to = r && lastTurn(threadId)?.id === r.turnId ? privateRoute()?.choice : undefined;
  if (!r || !to || (to.provider === r.by.provider && to.model === r.by.model) || (r.images.length && !readsImages(to))) return null;
  return { turnId: r.turnId, provider: to.provider, model: to.model };
}
/** Send the refused message again, as it was. The caller has already put the conversation on the other model. */
export function retryRefused(threadId: string, idemKey: string | null): StartTurn | null {
  const r = refused.get(threadId);
  return r ? startTurn(threadId, r.message, idemKey, r.images) : null;
}

export function startTurn(threadId: string, message: string, idemKey: string | null, images: string[] = []): StartTurn {
  const r = claimTurn(threadId, idemKey);
  if (r.replay) return { replay: r.replay };
  if (r.active) return { active: r.active };
  refused.delete(threadId);
  const turn = r.turn!;
  setThreadState(threadId, "working");
  touchThread(threadId);
  emit(threadId, turn.id, { t: "status", state: "working" });
  publishNotice({ type: "thread", id: threadId, op: "working" });
  const ac = new AbortController();
  const entry: Live = { ac, runId: null, cancelled: false, done: Promise.resolve() };
  live.set(turn.id, entry);
  entry.done = run(threadId, turn.id, message, entry, images).finally(() => live.delete(turn.id));
  return { turn };
}

/** For tests: wait until a turn's background run settled. */
export async function turnSettled(turnId: string): Promise<void> {
  await live.get(turnId)?.done;
  await stopping.get(turnId);
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/**
 * Keep asking Hermes to stop the run until it accepts. One request is not enough: in the
 * first seconds of a run (its agent is still being built) Hermes answers `run_not_found`
 * and — because hanging up at that moment does not interrupt it either — the run would go
 * on to call the model and its tools with nobody watching. It also answers `run_not_found`
 * for a run that already ended, so this gives up after `OMNI_HERMES_STOP_RETRY_MS`.
 */
function stopUntilAccepted(turnId: string, entry: Live): void {
  if (stopping.has(turnId)) return;
  const p = keepStopping(entry).finally(() => stopping.delete(turnId));
  stopping.set(turnId, p);
}
async function keepStopping(entry: Live): Promise<void> {
  const deadline = Date.now() + omniConfig.stopRetryMs();
  let wait = 250;
  for (;;) {
    if (entry.runId) {
      try {
        if (await hermes.stopRun(entry.runId)) return;
      } catch {
        /* unreachable or refused: try again until the deadline */
      }
    }
    if (Date.now() + wait > deadline) return;
    await sleep(wait);
    wait = Math.min(1000, wait * 2);
  }
}

/** Cancel a running turn: hang up, and ask Hermes to stop the run by id until it does.
 *  Returns false when it is not running here. */
export function cancelTurn(turnId: string): boolean {
  const e = live.get(turnId);
  if (!e) return false;
  if (e.cancelled) return true;
  e.cancelled = true;
  // Hermes names the run in its first frame. A cancel that lands before that waits for it
  // (briefly) — hanging up without a run id would leave nothing to stop the run with.
  if (e.runId) e.ac.abort();
  else setTimeout(() => e.ac.abort(), RUN_ID_WAIT_MS).unref?.();
  stopUntilAccepted(turnId, e);
  return true;
}

/** Runs a restart left behind (their turns are swept as `interrupted`): ask Hermes to stop
 *  each, once, best effort — the stream that would have told it is gone. */
export function stopOrphanedRuns(runIds: string[]): void {
  for (const id of runIds) void hermes.stopRun(id).catch(() => false);
}

/** A cancel with no run id yet waits this long for Hermes' first frame before hanging up. */
const RUN_ID_WAIT_MS = 5_000;
/** How long a write's tool row may take to read before the card waits for the run's end. */
const VERIFY_TIMEOUT_MS = 3_000;
/** After the terminal frame Hermes sends `done` and closes; wait this long for that. */
const DRAIN_MS = 2_000;

async function run(threadId: string, turnId: string, message: string, entry: Live, images: string[] = []): Promise<void> {
  const startedAt = Date.now();
  const norm = new HermesNormalizer(turnId);
  let watcher: Awaited<ReturnType<typeof watchPendingCreates>> | null = null;
  let seenWrites = 0;
  const onCard = (card: ReturnType<typeof buildCard>) => {
    saveCard(threadId, turnId, card);
    emit(threadId, turnId, { t: "card", card });
    publishNotice({ type: "card", id: card.noteId, op: card.op, threadId });
  };
  const handleWrite = async (w: WriteSignal) => {
    const r = await cardForWrite(w, threadId).catch(() => ({}) as { card?: undefined; pending?: PendingCreate });
    if (r.card) onCard(r.card);
    else if (r.pending) {
      if (!watcher) watcher = await watchPendingCreates([], (wr, meta) => onCard(buildCard(wr, meta, threadId)));
      watcher.add(r.pending);
    }
  };
  const cap = setTimeout(() => entry.ac.abort(), omniConfig.turnMaxMs());
  cap.unref?.();
  let errorCode: string | null = null;
  let timedOut = false;
  let completedReply: string | undefined;
  /** For the model access watcher: what ran, and what its tools answered. */
  let ran: ModelChoice | null = null;
  let toolRows: ToolRow[] | null = null;
  let drain: NodeJS.Timeout | undefined;
  const handle = (ev: OmniEvent) => {
    if (ev.t === "init" && norm.runId && !entry.runId) {
      entry.runId = norm.runId;
      setTurnRun(turnId, norm.runId);
      if (entry.cancelled) entry.ac.abort(); // the cancel was waiting for this id
    }
    if (ev.t === "result" && !ev.ok) errorCode = ev.errorCode ?? "agent_failed";
    emit(threadId, turnId, ev);
  };
  /** Read the tool rows this turn wrote so far and settle the calls they answer. */
  const verifyFromTranscript = async () => {
    const rows = await hermes.getMessages(threadId, { limit: 60, timeoutMs: VERIFY_TIMEOUT_MS }).catch(() => null);
    if (!rows) return;
    // Only this turn's rows — the ones after the newest user message (Hermes stores it when
    // the turn starts): an earlier turn's result for the same tool is not this call's.
    let from = 0;
    rows.forEach((r, i) => {
      if (r.role === "user") from = i + 1;
    });
    for (const ev of norm.reconcile(toolRowsOf(rows.slice(from)), false)) emit(threadId, turnId, ev);
  };
  const flushWrites = async () => {
    while (seenWrites < norm.writes.length) await handleWrite(norm.writes[seenWrites++]!);
  };
  try {
    // The model chosen for this conversation (re-checked against the allowlist each turn).
    // No choice after an earlier one = Hermes' default, sent explicitly (see `runtimeForTurn`).
    // An Auto thread asks the decision model which model this message goes to (`auto-model.ts`).
    let thread = getThread(threadId);
    forgetLeftOut(threadId);
    const keepsPrivate = omniConfig.privateChats() === "on";
    const keepOn = privateRoute()?.choice ?? null;
    if (keepsPrivate) {
      await Promise.race([accessSettled(), sleep(2_000)]); // what the last turn opened counts for this one
      // A private note was opened here: from now on Auto keeps the conversation where private ones stay.
      if (thread && isAuto(thread.modelChoice) && !thread.autoState?.personal && configuredRoutes().some((r) => mustNotRead(threadId, r.choice, keepOn))) {
        markChat(threadId, true);
        thread = getThread(threadId);
      }
    }
    // Auto taken out of the configuration acts like a choice taken off the allowlist (Hermes' default),
    // except for a personal-local thread, which fails closed in `decideAuto` rather than leave local.
    const runtime = thread && isAuto(thread.modelChoice) && (autoConfigured() || thread.autoState?.personal)
      ? (await decideAuto(thread, message, images.length, {
          hermesOptions: () => hermes.modelOptions(),
          history: () => hermes.getMessages(threadId, { limit: 12, timeoutMs: omniConfig.autoRouterTimeoutMs() }),
        })).choice
      : await runtimeForTurn(thread, () => hermes.modelOptions());
    // The model reads the whole conversation. One that may not is refused here, however it was chosen.
    const reader = keepsPrivate ? runtime ?? (await hermes.modelOptions()).current : null;
    if (reader && mustNotRead(threadId, reader, keepOn)) throw new AutoRefused("chat_private", "This conversation is private and this model may not read it");
    if (runtime) markThreadModelLocked(threadId);
    ran = runtime;
    for await (const frame of hermes.chatStream(threadId, message, entry.ac.signal, undefined, runtime, images, tuningOptions(thread?.tuning))) {
      if (frame.event === "run.completed") {
        reportRuntimeMismatch(threadId, runtime, frame.data.runtime);
        ran = runtimeOf(frame.data.runtime) ?? ran;
        if (watching()) toolRows = toolRowsOf(frame.data.messages, norm.runStartSec);
      }
      if (norm.ended) continue; // draining to Hermes' own end of stream
      const events = norm.push(frame);
      // Only terminal normalized text, never commentary, deltas or tool summaries.
      const terminalMessages = Array.isArray(frame.data.messages) ? frame.data.messages : [];
      const finalMessage = terminalMessages.at(-1) as { role?: string; display_kind?: string } | undefined;
      if (frame.event === "run.completed" && finalMessage?.role === "assistant" && finalMessage.display_kind !== "hidden" && events.some(ev => ev.t === "result" && ev.ok)) {
        const finalText = events.filter((ev): ev is Extract<OmniEvent, { t: "text" }> => ev.t === "text").at(-1);
        completedReply = finalText?.text;
      }
      for (const ev of events) handle(ev);
      if (!norm.ended && norm.needsVerification) await verifyFromTranscript();
      await flushWrites();
      // The terminal frame is read. Let Hermes finish the response itself (`done`, close)
      // rather than hanging up on it; if it does not, stop waiting.
      if (norm.ended) (drain = setTimeout(() => entry.ac.abort(), DRAIN_MS)).unref?.();
    }
    if (!norm.ended) {
      if (entry.cancelled) emit(threadId, turnId, { t: "result", ok: false, durationMs: 0, errorCode: (errorCode = "cancelled") });
      else {
        timedOut = entry.ac.signal.aborted;
        errorCode = timedOut ? "timeout" : "stream_ended";
        emit(threadId, turnId, { t: "result", ok: false, durationMs: 0, errorCode });
        // The gateway gave up on a run that may still be going: it must not go on alone.
        if (timedOut) stopUntilAccepted(turnId, entry);
      }
    }
  } catch (e) {
    // A stream that breaks AFTER its terminal frame changes nothing: the turn is decided.
    if (!norm.ended) {
      errorCode = entry.cancelled ? "cancelled" : e instanceof HermesError || e instanceof AutoRefused ? e.code : "internal_error";
      if (!e || !(e instanceof HermesError || e instanceof AutoRefused)) console.error(`[omni] turn ${turnId} failed: ${(e as Error)?.message}`);
      emit(threadId, turnId, { t: "result", ok: false, durationMs: 0, errorCode });
      // Silence past the idle limit: the run is still Hermes' — stop it. (A broken stream or
      // a refused request leaves nothing to stop.)
      if (!entry.cancelled && errorCode === "hermes_timeout") stopUntilAccepted(turnId, entry);
    }
  } finally {
    clearTimeout(cap);
    clearTimeout(drain);
  }
  // Whatever throws below, the thread's cards are told the turn is over.
  let turnStatus: "cancelled" | "done" | "error" = "error";
  try {
  // The run did not end with its transcript (cancelled, cut off, timed out): a write it had
  // already made is still a write — read its row once more before the turn is closed.
  if (!norm.ended && norm.needsVerification) {
    await verifyFromTranscript().catch(() => {});
    await flushWrites().catch(() => {});
  }
  (watcher as Awaited<ReturnType<typeof watchPendingCreates>> | null)?.close();
  // A tool call the plugin paused for the person's approval dies with the turn: nobody is
  // holding that call any more, so its card must not stay answerable.
  for (const a of pendingTurnCommands(threadId, startedAt)) {
    if (!closeApproval(a.id, "cancelled", "turn-ended", null, null)) continue;
    omniAudit({ actor: "gateway", via: "turn-ended", action: "approval.cancel", approvalId: a.id, threadId, digest: a.digest, status: "ok" });
    emit(threadId, turnId, { t: "approval", approval: approvalView({ ...a, status: "cancelled", decidedVia: "turn-ended", decidedAt: Date.now() }) });
    publishNotice({ type: "approval", id: a.id, op: "cancelled", threadId });
  }
  const cancelled = errorCode === "cancelled";
  turnStatus = cancelled ? "cancelled" : errorCode ? "error" : "done";
  if (errorCode === "model_refused" && ran) {
    if (refused.size >= MAX_REFUSED) refused.delete(refused.keys().next().value!);
    refused.set(threadId, { turnId, message, images, by: ran });
  }
  endTurn(turnId, turnStatus, errorCode);
  const pendingHere = listApprovals(omniConfig.ownerEmail(), "pending").some((a) => a.threadId === threadId);
  const state: ThreadState = pendingHere ? "needs-you" : cancelled ? "waiting" : errorCode ? "needs-you" : "done";
  setThreadState(threadId, state);
  touchThread(threadId);
  if (!cancelled) bumpUnread(threadId);
  emit(threadId, turnId, { t: "status", state, ...(errorCode ? { reason: errorCode } : {}) });
  publishNotice({ type: "thread", id: threadId, op: state });
  // A stream can survive backgrounding, and one device cannot speak for the others.
  // Send completion according to each device’s preview preference; the OS handles presentation.
  // A Comms-owned thread (comms/omni.ts: @Omni, catch me up) is read in Comms, not the Omni app: no
  // thread push for it (a draft it proposes is still announced as the approval it is).
  const t = getThread(threadId);
  const push = () => pushOmni("OMNI_THREAD", threadId, !errorCode ? completedReply : undefined);
  if (!cancelled && t && t.source !== "comms") askedOnWatch.has(turnId) ? pushUnlessRead(threadId, push) : push();
  } finally {
    askedOnWatch.delete(turnId);
    // A turn that was stopped leaves nothing unread for the watch to show: then the draft is announced now.
    for (const push of heldDrafts.get(turnId) ?? []) getThread(threadId)?.unread ? pushUnlessRead(threadId, push) : push();
    heldDrafts.delete(turnId);
    notifyTurnEnded(threadId, turnStatus);
    // After everything else, on its own: it only takes notes (omni/model-access.ts). A turn Hermes refused
    // before it ran showed no model anything.
    if (entry.runId && watching()) watchTurn(async () => ({ threadId, turnId, model: ran ?? (await hermes.modelOptions()).current, rows: toolRows ?? (await rowsOfTurn(threadId, norm.runStartSec)) }));
    // Then, for an answer that worked: did it go without private notes its question was about? (omni/left-out.ts)
    if (turnStatus === "done" && omniConfig.privateChats() !== "off")
      void accessSettled().then(async () => judgeTurn({ threadId, turnId, model: ran ?? (await hermes.modelOptions()).current, message }))
        .catch((e) => console.error(`[omni] left out: a turn could not be judged (${(e as Error)?.name ?? "error"})`));
  }
}
/** The tool rows of a turn that ended without its transcript (stopped, cut off). */
const rowsOfTurn = async (threadId: string, sinceSec: number | undefined): Promise<ToolRow[]> => toolRowsOf(await hermes.getMessages(threadId, { limit: 60, timeoutMs: VERIFY_TIMEOUT_MS }), sinceSec);

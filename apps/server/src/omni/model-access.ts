/**
 * Model access (docs/model-access.md): which of the owner's notes each AI may see, by tag.
 *
 * The owner says, per AI: everything, everything except some tags, or only some tags. No AI and no
 * tag is known to this file, and without a saved policy it does nothing.
 *
 * This version WATCHES. It blocks nothing and changes no turn. After a turn it notes which notes
 * and earlier conversations the model was shown, with the tags they had, and the report applies the
 * policy AS IT IS NOW to those observations: a changed rule is tried on the days already recorded.
 * Only ids, tags, tool names and counts are kept, never text or titles, for KEEP_DAYS.
 *
 * A model reads the whole conversation, so it may read one only if it may see every note opened in
 * it. One that began before the watching did, or was not begun by the owner in the app, is
 * "unsorted": nobody knows what is in it.
 *
 * `privateChats` is the one part that acts at once: Auto (auto-model.ts) goes by it. `readable` answers the
 * agent's tools, which act on it only once they enforce; left-out.ts acts only with OMNI_PRIVATE_CHATS=on.
 */
import { db, resolveVaultEntry } from "../db";
import { VaultError, vaultClient } from "../parachute";
import type { ModelChoice } from "./hermes-client";
import { bareToolName, type ToolRow } from "./stream";
import { getThread, setThreadAutoState, threadTitle } from "./store";

export const KEEP_DAYS = 30;
export const REPORT_DAYS = 7;
const DAY = 86_400_000;
const MAX_RULES = 50;
const MAX_TAGS = 100;
const MAX_LOOKUPS = 100;
const MAX_EXAMPLES = 20;
/** More different tag combinations than this in one conversation: too much to judge, so unsorted. */
const MAX_KINDS = 2_000;
export const PRIVATE_MAX = 500;

/** What an AI may see: everything; notes with at least one of these tags (none = nothing); or notes with none of them. */
export type Access = "all" | { only: string[] } | { except: string[] };
export interface Policy {
  watching: boolean;
  /** `model` "*" = every model of that provider without a rule of its own. */
  rules: Array<{ provider: string; model: string; access: Access }>;
  /** Every model without a rule: what is added later. */
  other: Access;
  /** For Auto: what makes a conversation private, in the owner's words (null = Prism's own), and the AI it stays on (null = Auto's local one). */
  privateChats: { about: string | null; keepOn: ModelChoice | null };
}

db.exec(`
  -- The first draft of this (2026-12-27) went by label sets and was never released.
  DROP TABLE IF EXISTS omni_model_access;
  DROP TABLE IF EXISTS omni_chat_labels;
  DROP TABLE IF EXISTS omni_access_log;
  CREATE TABLE IF NOT EXISTS omni_ai_access (
    vault_id TEXT PRIMARY KEY,
    policy TEXT NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS omni_chat_contents (
    thread_id TEXT PRIMARY KEY,
    contents TEXT NOT NULL,         -- JSON Contents
    sorted INTEGER NOT NULL,        -- 0 = it may hold things nobody looked at
    turns INTEGER NOT NULL          -- how many of its turns were watched
  );
  CREATE TABLE IF NOT EXISTS omni_seen_log (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    at INTEGER NOT NULL,
    thread_id TEXT NOT NULL,
    turn_id TEXT NOT NULL,
    provider TEXT NOT NULL,
    model TEXT NOT NULL,
    kind TEXT NOT NULL,             -- turn | note | chat | tool
    ref TEXT NOT NULL,              -- note id, thread id or tool name
    held TEXT,                      -- note: JSON tags; turn and chat: JSON Contents; NULL = unknown
    n INTEGER NOT NULL DEFAULT 1
  );
  CREATE INDEX IF NOT EXISTS omni_seen_log_at ON omni_seen_log(at);
`);

const vaultId = (): string => resolveVaultEntry().id;

// ── the policy ──────────────────────────────────────────────────────────────

export function policy(): Policy | null {
  const r = db.prepare("SELECT policy FROM omni_ai_access WHERE vault_id = ?").get(vaultId()) as { policy: string } | undefined;
  return r ? (JSON.parse(r.policy) as Policy) : null;
}
export function savePolicy(p: Policy): void {
  db.prepare("INSERT INTO omni_ai_access (vault_id, policy, updated_at) VALUES (?, ?, ?) ON CONFLICT (vault_id) DO UPDATE SET policy = excluded.policy, updated_at = excluded.updated_at").run(vaultId(), JSON.stringify(p), Date.now());
}

const asObj = (v: unknown): Record<string, unknown> | null => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null);
function parseAccess(v: unknown): Access | null {
  if (v === "all") return "all";
  const o = asObj(v);
  const key = o && "only" in o ? "only" : "except";
  const raw = o?.[key];
  if (!o || Object.keys(o).length !== 1 || !Array.isArray(raw) || raw.length > MAX_TAGS) return null;
  if (raw.some((t) => typeof t !== "string" || !t.trim() || t.length > 200)) return null;
  const tags = [...new Set((raw as string[]).map((t) => t.trim().replace(/^#/, "")))];
  // "Everything except nothing" would look like a limit and be none.
  return key === "only" ? { only: tags } : tags.length ? { except: tags } : null;
}
function parseChoice(v: unknown): ModelChoice | null {
  const r = asObj(v);
  const provider = typeof r?.provider === "string" ? r.provider.trim() : "";
  const model = typeof r?.model === "string" ? r.model.trim() : "";
  return provider && model && provider.length <= 80 && model.length <= 200 ? { provider, model } : null;
}
/** A policy as the owner wrote it, or what is wrong with it. */
export function parsePolicy(v: unknown): Policy | string {
  const o = asObj(v);
  if (!o || typeof o.watching !== "boolean") return "watching: true or false";
  if (!Array.isArray(o.rules) || o.rules.length > MAX_RULES) return `There can be ${MAX_RULES} AIs at most.`;
  const rules: Policy["rules"] = [];
  for (const raw of o.rules as unknown[]) {
    const m = parseChoice(raw);
    if (!m) return "Every rule needs a provider and a model.";
    if (rules.some((x) => x.provider === m.provider && x.model === m.model)) return `${m.provider} ${m.model} is there twice.`;
    const access = parseAccess(asObj(raw)!.access);
    if (!access) return `Choose what ${m.model === "*" ? m.provider : m.model} may see: everything, everything except some tags, or only some tags.`;
    rules.push({ ...m, access });
  }
  const other = parseAccess(o.other);
  if (!other) return "Choose what an AI you add later may see: everything, everything except some tags, or only some tags.";
  const pc = o.privateChats === undefined ? {} : asObj(o.privateChats);
  if (!pc || (pc.about != null && typeof pc.about !== "string")) return "Say in words what counts as private.";
  const about = ((pc.about as string | null | undefined) ?? "").replace(/\s+/g, " ").trim();
  if (about.length > PRIVATE_MAX) return `Say what counts as private in up to ${PRIVATE_MAX} characters.`;
  const keepOn = pc.keepOn == null ? null : parseChoice(pc.keepOn);
  if (pc.keepOn != null && !keepOn) return "Choose the AI private conversations stay on.";
  return { watching: o.watching, rules, other, privateChats: { about: about || null, keepOn } };
}

export function accessFor(p: Policy, m: ModelChoice): Access {
  const of = p.rules.filter((r) => r.provider === m.provider);
  return (of.find((r) => r.model === m.model) ?? of.find((r) => r.model === "*"))?.access ?? p.other;
}
/** What is known of a conversation: the tags of each kind of note opened in it, and whether Auto judged it private. */
export interface Contents { notes: string[][]; private: boolean }
export const maySeeNote = (a: Access, tags: string[]): boolean =>
  a === "all" || ("only" in a ? tags.some((t) => a.only.includes(t)) : !tags.some((t) => a.except.includes(t)));
/** May a conversation be read? `null` = unsorted. A private one is only for an AI that sees everything, or the one it is kept on. */
export const maySeeChat = (a: Access, c: Contents | null, keptOnThis = false): boolean =>
  a === "all" || (c !== null && (!c.private || keptOnThis) && c.notes.every((tags) => maySeeNote(a, tags)));

// ── what a tool showed ──────────────────────────────────────────────────────

export interface Shown {
  /** Note id → its tags, null when the result did not say. */
  notes: Map<string, string[] | null>;
  /** Ids read out of a result that could not be parsed (cut short): they may not be notes. */
  guessed: Set<string>;
  chats: Set<string>;
}
const ID = /^[A-Za-z0-9][A-Za-z0-9_-]{5,63}$/;
const BODY = ["content", "preview", "snippet", "text", "metadata"];

/**
 * The notes and conversations in one tool result, by their SHAPE and not by the tool's name: agents
 * name their vault tools differently. A note has an id, a path, and tags or some of its text (a bare
 * link to a note has neither). A conversation found by a search has a `session_id` and its messages.
 */
export function shownIn(content: string, into: Shown = { notes: new Map(), guessed: new Set(), chats: new Set() }): Shown {
  let left = 20_000;
  const walk = (v: unknown, depth: number): void => {
    if (left-- <= 0 || depth > 12) return;
    // An MCP result often holds its JSON as a string.
    if (typeof v === "string") return void (/^\s*[[{]/.test(v) && read(v, depth + 1));
    if (Array.isArray(v)) return v.forEach((x) => walk(x, depth + 1));
    const o = asObj(v);
    if (!o) return;
    if (typeof o.id === "string" && ID.test(o.id) && typeof o.path === "string" && (Array.isArray(o.tags) || BODY.some((k) => k in o))) {
      const tags = Array.isArray(o.tags) ? o.tags.filter((t): t is string => typeof t === "string") : null;
      if (tags || !into.notes.has(o.id)) into.notes.set(o.id, tags);
      return; // what is inside a note is the note's
    }
    if (typeof o.session_id === "string" && ("messages" in o || "snippet" in o)) return void into.chats.add(o.session_id);
    for (const x of Object.values(o)) walk(x, depth + 1);
  };
  const read = (s: string, depth: number): void => {
    let parsed: unknown;
    try {
      parsed = JSON.parse(s);
    } catch {
      if (/\\*"path\\*"\s*:/.test(s)) for (const m of s.matchAll(/\\*"id\\*"\s*:\s*\\*"([A-Za-z0-9_-]{6,64})\\*"/g)) into.guessed.add(m[1]!);
      return;
    }
    walk(parsed, depth);
  };
  read(content, 0);
  return into;
}

// ── watching ────────────────────────────────────────────────────────────────

interface ChatRow { contents: Contents; sorted: boolean; turns: number }
function chatRow(threadId: string): ChatRow | null {
  const r = db.prepare("SELECT contents, sorted, turns FROM omni_chat_contents WHERE thread_id = ?").get(threadId) as { contents: string; sorted: number; turns: number } | undefined;
  return r ? { contents: JSON.parse(r.contents) as Contents, sorted: !!r.sorted, turns: r.turns } : null;
}
/** What is in a conversation; null = unsorted. */
export function chatContents(threadId: string): Contents | null {
  const r = chatRow(threadId);
  return r?.sorted ? r.contents : null;
}
const turnsRun = (threadId: string): number => (db.prepare("SELECT COUNT(*) AS n FROM omni_turns WHERE thread_id = ? AND run_id IS NOT NULL").get(threadId) as { n: number }).n;
const saveChat = (threadId: string, c: Contents, sorted: boolean, turns: number): void =>
  void db.prepare("INSERT INTO omni_chat_contents (thread_id, contents, sorted, turns) VALUES (?, ?, ?, ?) ON CONFLICT (thread_id) DO UPDATE SET contents = excluded.contents, sorted = excluded.sorted, turns = excluded.turns").run(threadId, JSON.stringify(c), sorted ? 1 : 0, turns);

/**
 * The owner's own word on a conversation. Private: it stays so. Not private: what is in it now is fine for
 * every AI; what is opened in it later counts again.
 */
export function markChat(threadId: string, secret: boolean): void {
  const had = chatRow(threadId);
  if (secret) saveChat(threadId, { notes: had?.contents.notes ?? [], private: true }, had?.sorted ?? false, had?.turns ?? 0);
  else saveChat(threadId, { notes: [], private: false }, true, turnsRun(threadId));
  const auto = getThread(threadId)?.autoState;
  if (auto || secret) setThreadAutoState(threadId, { current: auto?.current ?? null, last: auto?.last ?? null, personal: secret });
}

export type Privacy = "open" | "private" | "unsorted";
/** The label of a conversation: may every one of these AIs read it? Private = something in it is not for one of them. */
export function privacyOf(threadId: string, models: ModelChoice[], keepOn: ModelChoice | null): Privacy {
  const p = policy();
  const limited = p ? models.map((m) => ({ a: accessFor(p, m), kept: sameModel(m, keepOn) })).filter((x) => x.a !== "all") : [];
  if (!limited.length) return "open";
  const r = chatRow(threadId);
  if (r?.contents.private || getThread(threadId)?.autoState?.personal) return "private";
  const c = r?.sorted ? r.contents : null;
  // A conversation nobody has written in yet holds nothing.
  if (!c) return OWN_SOURCES.has(getThread(threadId)?.source ?? "") && !turnsRun(threadId) ? "open" : "unsorted";
  return limited.every((x) => maySeeChat(x.a, c, x.kept)) ? "open" : "private";
}
const sameModel = (a: ModelChoice | null, b: ModelChoice | null): boolean => !!a && !!b && a.provider === b.provider && a.model === b.model;
/** Is it KNOWN that this model may not read this conversation? (Unsorted = not known: an old chat goes on as it was.) */
export function mustNotRead(threadId: string, m: ModelChoice, keepOn: ModelChoice | null): boolean {
  const p = policy();
  const a = p ? accessFor(p, m) : "all";
  if (a === "all") return false;
  const c = chatRow(threadId)?.contents ?? { notes: [], private: false };
  return !maySeeChat(a, { ...c, private: c.private || !!getThread(threadId)?.autoState?.personal }, sameModel(m, keepOn));
}

/** Only a conversation the owner began in the app, and watched from its first turn, is known from the start. */
const OWN_SOURCES = new Set(["text", "voice"]);
/** The conversation as a turn found it. A turn that ran and
 *  nobody watched (watching was off, a failure) leaves it unsorted. */
function before(threadId: string, turnId: string): ChatRow {
  const had = chatRow(threadId) ?? { contents: { notes: [], private: false }, sorted: OWN_SOURCES.has(getThread(threadId)?.source ?? ""), turns: 0 };
  const earlier = (db.prepare("SELECT COUNT(*) AS n FROM omni_turns WHERE thread_id = ? AND run_id IS NOT NULL AND rowid < (SELECT rowid FROM omni_turns WHERE id = ?)").get(threadId, turnId) as { n: number }).n;
  return { ...had, sorted: had.sorted && had.turns === earlier, turns: earlier };
}

export interface Watched {
  threadId: string;
  turnId: string;
  /** The model that ran. */
  model: ModelChoice | null;
  rows: ToolRow[];
}

export const watching = (): boolean => !!policy()?.watching;

/** The tags of notes whose result did not carry them; null = could not be read. */
async function lookUp(ids: string[], guessed: Set<string>): Promise<Map<string, string[] | null>> {
  const out = new Map<string, string[] | null>();
  const client = vaultClient(vaultId(), { timeoutMs: 5_000 });
  const todo = ids.slice(0, MAX_LOOKUPS);
  for (const id of ids.slice(MAX_LOOKUPS)) if (!guessed.has(id)) out.set(id, null);
  const worker = async () => {
    for (let id = todo.shift(); id; id = todo.shift()) {
      try {
        out.set(id, tidy((await client.getNote(id, { includeContent: false, includeMetadata: ["title"] })).tags));
      } catch (e) {
        // A guessed id the vault does not know was not a note.
        if (!(guessed.has(id) && e instanceof VaultError && e.status === 404)) out.set(id, null);
      }
    }
  };
  await Promise.all(Array.from({ length: 6 }, worker));
  return out;
}
const tidy = (tags: string[] | null | undefined): string[] => [...new Set(tags ?? [])].sort();

async function observe(w: Watched): Promise<void> {
  if (!watching()) return;
  const shown: Shown = { notes: new Map(), guessed: new Set(), chats: new Set() };
  const tools = new Map<string, number>();
  for (const row of w.rows) {
    const one = shownIn(row.content);
    for (const [id, tags] of one.notes) if (tags || !shown.notes.has(id)) shown.notes.set(id, tags);
    for (const id of one.guessed) shown.guessed.add(id);
    for (const id of one.chats) if (id !== w.threadId) shown.chats.add(id);
    // Nothing recognised: Prism cannot tell what this tool showed, only that it ran.
    if (!one.notes.size && !one.guessed.size && !one.chats.size) {
      const name = bareToolName(row.name).slice(0, 100);
      tools.set(name, (tools.get(name) ?? 0) + 1);
    }
  }
  const seen = new Map<string, string[] | null>();
  for (const [id, tags] of shown.notes) if (tags) seen.set(id, tidy(tags));
  const unknown = [...new Set([...shown.notes.keys(), ...shown.guessed])].filter((id) => !seen.has(id));
  if (unknown.length) for (const [id, tags] of await lookUp(unknown, shown.guessed)) seen.set(id, tags);

  db.transaction(() => {
    const at = Date.now();
    const had = before(w.threadId, w.turnId);
    // Auto judges a message before it is answered, so this turn already ran on a private conversation.
    const secret = had.contents.private || !!getThread(w.threadId)?.autoState?.personal;
    const ins = db.prepare("INSERT INTO omni_seen_log (at, thread_id, turn_id, provider, model, kind, ref, held, n) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)");
    const log = (kind: string, ref: string, held: unknown, n = 1) => ins.run(at, w.threadId, w.turnId, w.model?.provider ?? "", w.model?.model ?? "", kind, ref, held === null ? null : JSON.stringify(held), n);
    // The conversation as this turn found it: that is what the model was given to read.
    log("turn", w.threadId, had.sorted ? { ...had.contents, private: secret } : null);
    for (const [id, tags] of seen) log("note", id, tags);
    for (const id of shown.chats) log("chat", id, chatContents(id));
    for (const [name, n] of tools) log("tool", name, null, n);

    const now: Contents = { notes: [], private: secret };
    const kinds = new Set<string>();
    const add = (tags: string[]) => { const k = JSON.stringify(tags); if (!kinds.has(k)) { kinds.add(k); now.notes.push(tags); } };
    had.contents.notes.forEach(add);
    let sorted = had.sorted;
    for (const tags of seen.values()) {
      if (tags === null) sorted = false; // something was shown and nobody knows what
      else add(tags);
    }
    for (const id of shown.chats) {
      const c = chatContents(id);
      if (c === null) sorted = false;
      else { c.notes.forEach(add); now.private ||= c.private; }
    }
    if (kinds.size > MAX_KINDS) { sorted = false; now.notes = []; }
    saveChat(w.threadId, now, sorted, had.turns + 1);
    db.prepare("DELETE FROM omni_seen_log WHERE at < ?").run(at - KEEP_DAYS * DAY);
  })();
}

/** A note or conversation a model was not to see. `tags` / `contents` null = unknown. */
export interface Held { kind: "note" | "chat"; id: string; tags: string[] | null; contents: Contents | null }
export const maySee = (a: Access, h: Held, keptOnThis = false): boolean =>
  h.kind === "chat" ? maySeeChat(a, h.contents, keptOnThis) : a === "all" || (h.tags !== null && maySeeNote(a, h.tags));

/** Which of these notes and conversations may ALL of these models see? What is unknown, no. Nothing saved = nothing. */
export async function readable(models: ModelChoice[], notes: string[], chats: string[], keepOn: ModelChoice | null): Promise<{ notes: string[]; chats: string[]; held: Held[] }> {
  const p = policy();
  const who = p ? models.map((m) => ({ a: accessFor(p, m), kept: sameModel(m, keepOn) })) : [];
  const tags = notes.length && !who.every((w) => w.a === "all") ? await lookUp([...new Set(notes)], new Set()) : new Map<string, string[] | null>();
  const all: Held[] = [
    ...[...new Set(notes)].map((id): Held => ({ kind: "note", id, tags: tags.get(id) ?? null, contents: null })),
    ...[...new Set(chats)].map((id): Held => ({ kind: "chat", id, tags: null, contents: chatContents(id) })),
  ];
  const ok = new Set(who.length ? all.filter((h) => who.every((w) => maySee(w.a, h, w.kept))) : []);
  const ids = (kind: Held["kind"]) => all.filter((h) => h.kind === kind && ok.has(h)).map((h) => h.id);
  return { notes: ids("note"), chats: ids("chat"), held: all.filter((h) => !ok.has(h)) };
}
/** What a watched turn WAS shown and, by the policy, should not have been (while nothing enforces it). */
export function shownAgainst(turnId: string, a: Access, keptOnThis: boolean): Held[] {
  const rows = db.prepare("SELECT kind, ref, held FROM omni_seen_log WHERE turn_id = ? AND kind IN ('note', 'chat')").all(turnId) as Array<{ kind: Held["kind"]; ref: string; held: string | null }>;
  return rows
    .map((r): Held => ({ kind: r.kind, id: r.ref, tags: r.kind === "note" && r.held ? JSON.parse(r.held) : null, contents: r.kind === "chat" && r.held ? JSON.parse(r.held) : null }))
    .filter((h) => !maySee(a, h, keptOnThis));
}

let queue: Promise<void> = Promise.resolve();
/** Note what a finished turn was shown. Returns at once, one turn after another, and never fails the turn. */
export function watchTurn(w: () => Promise<Watched | null>): void {
  queue = queue.then(async () => {
    const x = await w();
    if (x) await observe(x);
  }).catch((e) => console.error(`[omni] model access: a turn could not be recorded (${(e as Error)?.name ?? "error"})`));
}
export const accessSettled = (): Promise<void> => queue;
export const resetModelAccessForTests = (): void => void db.exec("DELETE FROM omni_ai_access; DELETE FROM omni_chat_contents; DELETE FROM omni_seen_log;");

// ── the report ──────────────────────────────────────────────────────────────

export interface ModelReport {
  provider: string; model: string; access: Access;
  turns: number;
  /** Different notes shown, those the policy would have held back, and those whose tags are unknown. */
  notes: number; notesHeld: number; notesUnknown: number;
  /** Turns in a conversation this model may not read: because of what is in it, or because it is unsorted. */
  turnsHeld: number; turnsUnsorted: number;
  /** Earlier conversations found by a search, and those that would have been left out. */
  chats: number; chatsHeld: number;
  /** Tools whose result Prism could not judge. Only for a model that may not see everything. */
  tools: Array<{ name: string; count: number }>;
}
export interface Example { kind: "note" | "chat"; id: string; title: string | null;
  /** Of a note: its tags. Of a conversation: the tags of one note in it that this AI may not see. */
  tags: string[]; private: boolean; unsorted: boolean; provider: string; model: string; at: string }
export interface Report { days: number; since: string | null; models: ModelReport[]; examples: Example[] }

type LogRow = { at: number; thread_id: string; provider: string; model: string; kind: string; ref: string; held: string | null; n: number };

export async function report(p: Policy, privateOn: ModelChoice | null = p.privateChats.keepOn, days = REPORT_DAYS): Promise<Report> {
  const rows = db.prepare("SELECT at, thread_id, provider, model, kind, ref, held, n FROM omni_seen_log WHERE at >= ? ORDER BY id DESC").all(Date.now() - days * DAY) as LogRow[];
  const models = new Map<string, ModelReport & { seen: Set<string> }>();
  const examples = new Map<string, Example>();
  for (const r of rows) {
    const key = `${r.provider}\n${r.model}`;
    let m = models.get(key);
    if (!m) models.set(key, (m = { provider: r.provider, model: r.model, access: accessFor(p, r), turns: 0, notes: 0, notesHeld: 0, notesUnknown: 0, turnsHeld: 0, turnsUnsorted: 0, chats: 0, chatsHeld: 0, tools: [], seen: new Set() }));
    const tags = r.kind === "note" && r.held !== null ? (JSON.parse(r.held) as string[]) : null;
    const chat = r.kind !== "note" && r.held !== null ? (JSON.parse(r.held) as Contents) : null;
    const access = m.access;
    const mayRead = () => maySeeChat(access, chat, privateOn?.provider === r.provider && privateOn.model === r.model);
    const example = (kind: Example["kind"]) => {
      const k = `${kind}:${r.ref}:${key}`;
      if (examples.size < MAX_EXAMPLES && !examples.has(k))
        examples.set(k, {
          kind, id: r.ref, title: null, tags: tags ?? chat?.notes.find((t) => !maySeeNote(access, t)) ?? [], private: !!chat?.private,
          unsorted: !tags && !chat, provider: r.provider, model: r.model, at: new Date(r.at).toISOString(),
        });
    };
    if (r.kind === "turn") {
      m.turns++;
      if (mayRead()) continue;
      if (chat === null) m.turnsUnsorted++;
      else (m.turnsHeld++, example("chat"));
    } else if (r.kind === "tool") {
      if (m.access === "all") continue;
      const t = m.tools.find((x) => x.name === r.ref);
      if (t) t.count += r.n;
      else m.tools.push({ name: r.ref, count: r.n });
    } else {
      // The same note opened twice is one note. The newest sight of it counts.
      const k = `${r.kind}:${r.ref}`;
      if (m.seen.has(k)) continue;
      m.seen.add(k);
      if (r.kind === "note") {
        m.notes++;
        if (tags === null) m.notesUnknown += m.access === "all" ? 0 : 1;
        else if (!maySeeNote(m.access, tags)) (m.notesHeld++, example("note"));
      } else {
        m.chats++;
        if (!mayRead()) (m.chatsHeld++, example("chat"));
      }
    }
  }
  const client = vaultClient(vaultId(), { timeoutMs: 5_000 });
  await Promise.all([...examples.values()].map(async (e) => {
    if (e.kind === "chat") return void (e.title = threadTitle(getThread(e.id)));
    const n = await client.getNote(e.id, { includeContent: false, includeMetadata: ["title", "subject"] }).catch(() => null);
    const t = n?.metadata?.title ?? n?.metadata?.subject;
    e.title = typeof t === "string" && t ? t : (n?.path?.split("/").pop() ?? null);
  }));
  const first = db.prepare("SELECT MIN(at) AS at FROM omni_seen_log").get() as { at: number | null };
  return {
    days, since: first.at ? new Date(first.at).toISOString() : null,
    models: [...models.values()].map(({ seen: _, ...m }) => ({ ...m, tools: m.tools.sort((a, b) => b.count - a.count).slice(0, 12) })).sort((a, b) => b.turns - a.turns),
    examples: [...examples.values()],
  };
}

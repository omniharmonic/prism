/**
 * Normalise person notes to one shape (owner-approved, 2026-12-01). Five rewrites, each optional
 * with `--only`:
 *
 *   last-contact   `last_contact` folded into the canonical `last-contact` (the LATER date wins),
 *                  then removed. Unparseable dates that disagree are left alone and listed.
 *   emails         every address (`email`, `emails`, `contact_emails`, `channels.email`) in ONE
 *                  list `emails` (primary first), the primary in `email`; `contact_emails` and
 *                  `channels.email` removed. `contact` (free text: email OR phone) is left alone.
 *   ids            every `channels.*` chat id stored as a list (a single string becomes a one-item
 *                  list); a `merged_into` path becomes the target person's note id.
 *   empty-merge    on LIVE people only: `status` / `merged_into` / `merged_at` / `merged_by` /
 *                  `superseded_by` holding "" are removed.
 *   alias-emails   an alias that is an email address moves into `emails` — unless another live
 *                  person already holds it, it looks like a role/bot address, or `aliases` is a
 *                  comma-separated string (re-serialising it would change it); those are listed.
 *
 * Merged-away stubs (tag merged-stub / superseded, or status merged_into_canonical) only get `ids`.
 * Trashed notes are never touched. Nothing here changes who links to whom: every address and id
 * was already an identity key (src/identity.ts reads every one of these fields) — except an alias
 * email, which is why that rewrite refuses anything ambiguous.
 *
 * Dry run by default (counts + up to 10 note refs per rewrite; no write). `--apply
 * --backup-confirmed` writes ONE compare-and-set metadata PATCH per note, re-planned on a fresh
 * read; `channels` is always sent as the COMPLETE object (the vault replaces nested values). Each
 * write appends what it replaced to an undo log, which undo.ts replays.
 *   PARACHUTE_TOKEN=… node --import tsx scripts/vault-hygiene/normalise-people.ts \
 *     --vault-url http://127.0.0.1:1940 --production [--vault default] [--only emails]… [--limit 50]
 *   … --apply --backup-confirmed [--undo-log <file>]
 *   PARACHUTE_TOKEN=… node --import tsx scripts/vault-hygiene/undo.ts --log <undo log> --vault-url … --production [--apply]
 */
import { pathToFileURL } from "node:url";
import {
  guardTarget,
  HttpError,
  isLive,
  parseArgs,
  rateOf,
  readToken,
  ref,
  runCli,
  sample,
  scrub,
  Throttle,
  UndoLog,
  undoLogPath,
  UsageError,
  VaultApi,
  writeMode,
  type Ctx,
  type VaultNote,
} from "./lib";

const SCRIPT = "normalise-people";
export const OPS = ["last-contact", "emails", "ids", "empty-merge", "alias-emails"] as const;
export type Op = (typeof OPS)[number];

/** Every metadata key the planner reads (the lean listing asks for exactly these). */
export const KEYS = [
  "name", "email", "emails", "contact_emails", "channels", "aliases", "last-contact", "last_contact",
  "status", "merged_into", "merged_at", "merged_by", "superseded_by",
];

const EMAIL_RE = /^[^\s@<>,;]+@[^\s@<>,;]+\.[^\s@<>,;]+$/;
const isEmail = (s: string): boolean => EMAIL_RE.test(s.trim());
const lc = (s: string): string => s.trim().toLowerCase();
const DATE_RE = /^\d{4}-\d{2}-\d{2}/;
/** Role / bot mailboxes never become a person's address from an alias (the server's rule, worker/people.ts). */
const NONHUMAN_LOCAL = /(no-?reply|no_reply|donotreply|do-not-reply|notification|mailer-daemon|postmaster|bounce|automated)/;
const NONHUMAN_ROLES = new Set(["support", "billing", "hello", "info", "admin", "team", "help", "sales", "contact", "notifications", "newsletter", "news", "updates", "alerts"]);
const NONHUMAN_DOMAINS = ["e.read.ai"];
export function nonhuman(addr: string): boolean {
  const [local = "", domain = ""] = lc(addr).split("@");
  return NONHUMAN_LOCAL.test(local) || NONHUMAN_ROLES.has(local) || NONHUMAN_DOMAINS.some((d) => domain === d || domain.endsWith(`.${d}`)) || lc(addr) === "fred@fireflies.ai";
}

const isStub = (n: VaultNote): boolean => {
  const tags = n.tags ?? [];
  return tags.includes("merged-stub") || tags.includes("superseded") || n.metadata?.status === "merged_into_canonical";
};
const obj = (v: unknown): Record<string, unknown> | null => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null);
const present = (v: unknown): boolean => !(v === undefined || v === null || v === "" || (Array.isArray(v) && v.length === 0));

/** Addresses a stored value states, or null when its shape is unexpected (then the note is left alone). */
function addressesOf(v: unknown): string[] | null {
  if (v === undefined || v === null || v === "") return [];
  const parts = typeof v === "string" ? [v] : Array.isArray(v) && v.every((x) => typeof x === "string") ? (v as string[]) : null;
  if (!parts) return null;
  const out: string[] = [];
  for (const p of parts) for (const s of p.split(/[,;\s]+/).filter(Boolean)) {
    if (!isEmail(s)) return null; // prose / a phone in an address field: not ours to rewrite
    out.push(s.trim());
  }
  return out;
}

export interface Context {
  /** Lowercased address → ids of LIVE people that hold it (from the listing, every address field). */
  holders: Map<string, Set<string>>;
  /** Lowercased path → note id, for every person note. */
  pathToId: Map<string, string>;
}

export interface Plan {
  patch: Record<string, unknown>;
  /** What the patch replaces (null = the key was absent), for the undo log. */
  before: Record<string, unknown>;
  ops: Op[];
  /** Reasons a rewrite was left alone on this note, e.g. "last-contact:unparseable". */
  left: string[];
  /** Alias addresses not moved, with the reason. */
  ambiguousAliases: Array<{ alias: string; reason: string }>;
}

/** The rewrite of ONE note (pure). */
export function planPerson(note: VaultNote, ctx: Context, ops: readonly Op[] = OPS): Plan {
  const md = note.metadata ?? {};
  const patch: Record<string, unknown> = {};
  const done = new Set<Op>();
  const left: string[] = [];
  const ambiguousAliases: Plan["ambiguousAliases"] = [];
  const stub = isStub(note);
  const want = (o: Op) => ops.includes(o) && (!stub || o === "ids");
  const ch = obj(md.channels);
  const channelsOdd = md.channels !== undefined && md.channels !== null && !ch;
  let channels: Record<string, unknown> | null = ch ? { ...ch } : null;
  let channelsChanged = false;

  // last-contact
  if (want("last-contact") && present(md.last_contact)) {
    const a = md["last-contact"];
    const b = md.last_contact;
    const ok = (v: unknown): v is string => typeof v === "string" && DATE_RE.test(v) && !Number.isNaN(Date.parse(v.slice(0, 10)));
    let fine = true;
    if (present(a) && JSON.stringify(a) === JSON.stringify(b)) {
      // the same value twice: just drop the duplicate
    } else if (!present(a)) {
      if (ok(b)) patch["last-contact"] = b;
      else fine = false;
    } else if (ok(a) && ok(b)) {
      if (b.slice(0, 10) > a.slice(0, 10)) patch["last-contact"] = b; // the later date wins
    } else fine = false;
    if (fine) {
      patch.last_contact = null;
      done.add("last-contact");
    } else left.push("last-contact:unparseable");
  }

  // emails (+ alias-emails, which feed the same list)
  const fromEmail = addressesOf(md.email);
  const fromEmails = addressesOf(md.emails);
  const fromContactEmails = addressesOf(md.contact_emails);
  const fromChannel = ch ? addressesOf(ch.email) : [];
  let aliasMoves: string[] = [];
  let aliasesNext: unknown = undefined;
  if (want("alias-emails") && Array.isArray(md.aliases) && md.aliases.some((x) => typeof x === "string" && isEmail(x))) {
    const keep: unknown[] = [];
    for (const a of md.aliases as unknown[]) {
      if (typeof a !== "string" || !isEmail(a)) {
        keep.push(a);
        continue;
      }
      const others = [...(ctx.holders.get(lc(a)) ?? [])].filter((id) => id !== note.id);
      if (others.length) ambiguousAliases.push({ alias: a, reason: `held by another person (${others.slice(0, 3).join(", ")})` });
      else if (nonhuman(a)) ambiguousAliases.push({ alias: a, reason: "role/bot address" });
      else {
        aliasMoves.push(a.trim());
        continue; // moved out of aliases
      }
      keep.push(a);
    }
    if (aliasMoves.length) aliasesNext = keep;
  } else if (want("alias-emails") && typeof md.aliases === "string" && md.aliases.split(/[,;\n]/).some((s) => isEmail(s))) {
    left.push("alias-emails:aliases-is-a-string");
  }
  if (want("emails") || aliasMoves.length) {
    if ([fromEmail, fromEmails, fromContactEmails, fromChannel].some((x) => x === null)) {
      left.push("emails:unexpected-shape");
      if (aliasMoves.length) {
        for (const a of aliasMoves) ambiguousAliases.push({ alias: a, reason: "the note's address fields have an unexpected shape" });
        aliasMoves = [];
        aliasesNext = undefined;
      }
    } else {
      const fold = want("emails");
      const all = [...fromEmail!, ...fromEmails!, ...(fold ? [...fromContactEmails!, ...fromChannel!] : []), ...aliasMoves];
      const seen = new Set<string>();
      const list: string[] = [];
      const primaryRaw = fromEmail![0] ?? all[0];
      for (const e of primaryRaw ? [primaryRaw, ...all] : all) {
        if (seen.has(lc(e))) continue;
        seen.add(lc(e));
        list.push(lc(e));
      }
      if (list.length) {
        const curList = Array.isArray(md.emails) ? (md.emails as string[]) : typeof md.emails === "string" && md.emails ? [md.emails] : [];
        if (JSON.stringify(curList) !== JSON.stringify(list)) patch.emails = list;
        // `email` is either absent/"" or a valid address here (anything else stopped this rewrite).
        if (!present(md.email)) patch.email = list[0];
      }
      if (fold) {
        if (present(md.contact_emails) || md.contact_emails === "") patch.contact_emails = null;
        if (channels && "email" in channels) {
          delete channels.email;
          channelsChanged = true;
        }
      }
      if (aliasMoves.length) {
        patch.aliases = aliasesNext;
        done.add("alias-emails");
      }
      if (fold && (patch.emails !== undefined || patch.email !== undefined || patch.contact_emails !== undefined || channelsChanged)) done.add("emails");
    }
  }

  // ids
  if (want("ids")) {
    if (channelsOdd) left.push("ids:channels-not-an-object");
    else if (channels) {
      for (const [k, v] of Object.entries(channels)) {
        if (k === "email" || k === "phone") continue;
        if (typeof v === "string" && v.trim()) {
          channels[k] = [v.trim()];
          channelsChanged = true;
          done.add("ids");
        }
      }
    }
    const mi = md.merged_into;
    if (typeof mi === "string" && mi.includes("/")) {
      const id = ctx.pathToId.get(lc(mi.replace(/\.md$/i, "")));
      if (id && id !== note.id) {
        patch.merged_into = id;
        done.add("ids");
      } else left.push("ids:merged_into-unresolved");
    }
  }

  // empty-merge (live people only — `want` already excludes stubs)
  if (want("empty-merge")) {
    for (const k of ["status", "merged_into", "merged_at", "merged_by", "superseded_by"]) {
      if (md[k] === "" && !(k in patch)) {
        patch[k] = null;
        done.add("empty-merge");
      }
    }
  }

  if (channelsChanged && channels) patch.channels = Object.keys(channels).length ? channels : null;
  const before: Record<string, unknown> = {};
  for (const k of Object.keys(patch)) before[k] = Object.hasOwn(md, k) ? md[k] : null;
  return { patch, before, ops: OPS.filter((o) => done.has(o)), left, ambiguousAliases };
}

/** Lowercased address → live people that hold it, from every address field and email-shaped alias. */
export function buildContext(people: VaultNote[]): Context {
  const holders = new Map<string, Set<string>>();
  const pathToId = new Map<string, string>();
  for (const n of people) {
    if (n.path) pathToId.set(lc(n.path.replace(/\.md$/i, "")), n.id);
    if (isStub(n) || !isLive(n)) continue;
    const md = n.metadata ?? {};
    const ch = obj(md.channels);
    for (const v of [md.email, md.emails, md.contact_emails, ch?.email, md.aliases]) {
      for (const s of typeof v === "string" ? v.split(/[,;\s]+/) : Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []) {
        if (!isEmail(s)) continue;
        const set = holders.get(lc(s)) ?? new Set<string>();
        set.add(n.id);
        holders.set(lc(s), set);
      }
    }
  }
  return { holders, pathToId };
}

export async function main(argv: string[], ctx: Ctx): Promise<number> {
  const args = parseArgs(argv, ["vault-url", "vault", "only", "limit", "rate", "undo-log"]);
  for (const f of args.flags) if (!["apply", "backup-confirmed", "production"].includes(f)) throw new UsageError(`unknown flag --${f}`);
  const url = guardTarget(args.get("vault-url"), args.has("production"));
  const apply = writeMode(args);
  const limit = args.get("limit") ? Number(args.get("limit")) : Infinity;
  if (!(limit > 0)) throw new UsageError("--limit must be a positive number");
  const only = args.all("only");
  for (const o of only) if (!(OPS as readonly string[]).includes(o)) throw new UsageError(`--only must be one of ${OPS.join(", ")}`);
  const ops: readonly Op[] = only.length ? (only as Op[]) : OPS;
  const vault = new VaultApi(ctx, url, args.get("vault") ?? "default", readToken(ctx));

  ctx.log(`${apply ? "APPLY" : "DRY RUN"} — normalise person notes (${ops.join(", ")})`);
  const people = (await vault.listNotes({ tag: "person", includeMetadata: KEYS })).filter(isLive);
  const context = buildContext(people);
  const counts = Object.fromEntries(OPS.map((o) => [o, 0])) as Record<Op, number>;
  const examples = Object.fromEntries(OPS.map((o) => [o, [] as VaultNote[]])) as Record<Op, VaultNote[]>;
  const leftCounts = new Map<string, VaultNote[]>();
  const ambiguous: Array<{ note: VaultNote; alias: string; reason: string }> = [];
  const work: VaultNote[] = [];
  for (const n of people) {
    const p = planPerson(n, context, ops);
    for (const o of p.ops) {
      counts[o]++;
      examples[o].push(n);
    }
    for (const r of p.left) leftCounts.set(r, [...(leftCounts.get(r) ?? []), n]);
    for (const a of p.ambiguousAliases) ambiguous.push({ note: n, ...a });
    if (Object.keys(p.patch).length) work.push(n);
  }
  ctx.log(`  ${people.length} person notes; ${work.length} would change`);
  for (const o of ops) {
    ctx.log(`  ${o}: ${counts[o]}`);
    for (const n of sample(examples[o], 5)) ctx.log(`    e.g. ${ref(n)}`);
  }
  for (const [r, ns] of leftCounts) {
    ctx.log(`  left alone (${r}): ${ns.length}`);
    for (const n of sample(ns, 5)) ctx.log(`    ${ref(n)}`);
  }
  if (ambiguous.length) {
    ctx.log(`  alias addresses NOT moved (decide by hand): ${ambiguous.length}`);
    for (const a of ambiguous) ctx.log(`    ${ref(a.note)}: ${a.alias} — ${a.reason}`);
  }
  if (!apply) return 0;

  const log = new UndoLog(ctx, undoLogPath(args, ctx, SCRIPT));
  const throttle = new Throttle(ctx, rateOf(args));
  let written = 0;
  let conflicts = 0;
  let skipped = 0;
  let failed = 0;
  for (const n of work.slice(0, limit)) {
    await throttle.wait();
    try {
      const fresh = await vault.getNote(n.id, { includeContent: false });
      if (!fresh || !fresh.updatedAt || !isLive(fresh)) {
        skipped++;
        continue;
      }
      const p = planPerson(fresh, context, ops);
      if (!Object.keys(p.patch).length) {
        skipped++;
        continue;
      }
      const after = await vault.patch(fresh.id, { metadata: p.patch }, fresh.updatedAt);
      log.append({ kind: "vault-patch", script: SCRIPT, at: ctx.now().toISOString(), id: fresh.id, path: fresh.path ?? null, afterUpdatedAt: after.updatedAt ?? "", before: { metadata: p.before } });
      written++;
    } catch (e) {
      if (e instanceof HttpError && e.status === 409) conflicts++;
      else {
        failed++;
        ctx.log(`  failed ${n.id}: ${scrub(e instanceof Error ? e.message : String(e))}`);
      }
    }
  }
  ctx.log(`done: ${written} written, ${conflicts} conflict(s) (changed meanwhile — re-run), ${skipped} no longer need it, ${failed} failed. Undo log: ${log.path}`);
  return failed ? 1 : 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) void runCli(main);

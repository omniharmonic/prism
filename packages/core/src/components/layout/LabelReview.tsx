import { useEffect, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useVaultClient } from "../../data/VaultClientContext";
import { useAgentChatStore } from "../../lib/agent/chatStore";
import { HostServiceError, hostServiceErrorText, type HostServices, type LabelListing, type LabelOutcome, type LabelQuery, type LabelRow, type LabelSet, type LabelView } from "../../lib/host/services";
import { plainText } from "../../lib/search/match";
import { Button } from "../ui/Button";
import { Tags, input, muted, notes, opener, useWork } from "./CleanupSettings";

/**
 * Label review (docs/label-review.md): go through the labels a classifier gave, one tap per note.
 * A decided note stays where it is, with Undo, until the next page is asked for: nothing jumps
 * away under a finger.
 */
const VIEWS: Array<{ id: LabelView; label: string; empty: string }> = [
  { id: "check", label: "To check", empty: "Nothing left to check here." },
  { id: "recent", label: "Recent", empty: "No labels from a classifier here." },
  { id: "none", label: "No label", empty: "Every note here has a label." },
  { id: "person", label: "Yours", empty: "You haven’t decided any here yet." },
];
const FIRST: LabelQuery = { view: "check", label: null, folder: null, q: "", sort: "sure" };
/** Where the owner was, so opening a note and coming back does not start over. */
const place = new Map<string, LabelQuery>();
const SKIPPED: Record<LabelOutcome["skipped"][number]["why"], string> = {
  changed: "changed in the meantime", gone: "no longer there", rule: "decided by a fixed rule, so change them one at a time", failed: "couldn’t be saved",
};
const nameOf = (set: LabelSet, tag: string) => set.labels.find((l) => l.tag === tag)?.name ?? tag;

const Chip = ({ on, onClick, children }: { on: boolean; onClick: () => void; children: string }) =>
  <Button size="sm" variant="ghost" aria-pressed={on} className={on ? "bg-[var(--surface-selected)] hover:bg-[var(--surface-selected)]" : undefined} onClick={onClick}>{children}</Button>;

function why(set: LabelSet, r: LabelRow): string {
  if (!r.labels.length) return "No label yet";
  const name = r.labels.map((t) => nameOf(set, t)).join(" and ");
  if (r.labels.length > 1) return `Has both ${name}`;
  const sure = r.confidence === null ? "" : `${Math.round(r.confidence * 100)}%`;
  if (r.by === "person") return `${name}, your decision`;
  if (r.by === "rule") return `${name}, by a fixed rule`;
  if (r.by === "fail-safe") return `${name}, to be safe${sure && `. Model’s own answer: ${sure} sure`}`;
  return `${name}${sure && `, ${sure} sure`}`;
}

export function LabelReview({ host, onOpenNote }: { host: HostServices; onOpenNote?: () => void }) {
  const audience = useAgentChatStore((s) => s.scope);
  const scope = host.scope?.() ?? audience ?? "";
  const key = ["label-review", scope];
  const cache = useQueryClient();
  const query = useQuery({ queryKey: key, queryFn: () => host.labelReview!.status(), retry: false });
  const [editing, setEditing] = useState<{ from: Omit<LabelSet, "id"> & { id?: string }; existing: boolean } | null>(null);
  const [chosen, setChosen] = useState<string | null>(null);
  if (query.isLoading) return <p role="status" className="text-sm">Loading…</p>;
  if (query.isError || !query.data) {
    const denied = query.error instanceof HostServiceError && query.error.status === 403;
    // An app can be newer than the server it talks to.
    if (query.error instanceof HostServiceError && query.error.status === 404) return <p role="alert" className="text-sm">Label review needs a newer Prism Server. Update the server first.</p>;
    return <p role="alert" className="text-sm">{denied ? "Only the owner of this server can review labels." : "Couldn’t load label review."} {!denied && <button className="focus-ring underline" onClick={() => void query.refetch()}>Try again</button>}</p>;
  }
  const { sets, suggestions, atOnce } = query.data;
  const reload = () => cache.invalidateQueries({ queryKey: key });
  if (editing) return <SetEditor host={host} scope={scope} from={editing.from} existing={editing.existing} onDone={async (id) => { await reload(); if (id) setChosen(id); setEditing(null); }} />;
  const set = sets.find((s) => s.id === chosen) ?? sets[0];
  const add = <Button size="sm" variant={set ? "ghost" : "primary"} onClick={() => setEditing({ from: { name: "", prefix: "", labels: [] }, existing: false })}>{set ? "Add another" : "Choose labels"}</Button>;
  return <div className="space-y-4 text-sm">
    {!set && <p className={muted}>If something labels your notes on its own, such as a model that sorts them into two groups, choose those labels here. Then you can look through its verdicts and put right what it got wrong.</p>}
    <div className="flex flex-wrap items-center gap-2">
      {sets.length > 1 && sets.map((s) => <Chip key={s.id} on={s === set} onClick={() => setChosen(s.id)}>{s.name}</Chip>)}
      {sets.length === 1 && <h4 className="min-w-0 flex-1 break-words font-medium">{set!.name}</h4>}
      {set && <Button size="sm" variant="ghost" onClick={() => setEditing({ from: set, existing: true })}>Change</Button>}
      {add}
    </div>
    {suggestions.length > 0 && <div className="flex flex-wrap items-center gap-2"><span className={muted}>Found in your vault</span>
      {suggestions.map((s) => <Button key={s.id} size="sm" onClick={() => setEditing({ from: s, existing: false })}>{s.name}</Button>)}</div>}
    {set && <Review key={`${scope}:${set.id}:${set.prefix}:${set.labels.map((l) => l.tag).join()}`} host={host} scope={scope} set={set} atOnce={atOnce} onOpenNote={onOpenNote} />}
  </div>;
}

function Review({ host, scope, set, atOnce, onOpenNote }: { host: HostServices; scope: string; set: LabelSet; atOnce: number; onOpenNote?: () => void }) {
  const api = host.labelReview!;
  const spot = `${scope}:${set.id}`;
  const [q, setQ] = useState<LabelQuery>(() => { const was = place.get(spot); return was && (!was.label || set.labels.some((l) => l.tag === was.label)) ? was : FIRST; });
  const [text, setText] = useState(q.q);
  const [list, setList] = useState<LabelListing | null>(null);
  const [loading, setLoading] = useState(true);
  const [failed, setFailed] = useState("");
  /** Notes decided on this page, as they were on screen before. */
  const [decided, setDecided] = useState<Map<string, LabelRow>>(new Map());
  const [ticked, setTicked] = useState<Set<string>>(new Set());
  const [said, setSaid] = useState<{ text: string; ids: string[] } | null>(null);
  const { busy, error, act } = useWork();
  const top = useRef<HTMLDivElement>(null);
  const turn = useRef(0);

  const load = async (query: LabelQuery, fresh = false) => {
    const mine = ++turn.current;
    setLoading(true); setFailed("");
    try {
      const got = await api.list(set.id, query, 0, fresh);
      if (mine !== turn.current) return;
      setList(got); setDecided(new Map()); setTicked(new Set());
    } catch (e) { if (mine === turn.current) setFailed(hostServiceErrorText(e)); } finally { if (mine === turn.current) setLoading(false); }
  };
  useEffect(() => { place.set(spot, q); void load(q); return () => { turn.current++; }; }, [q]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { if (text === q.q) return; const t = setTimeout(() => change({ q: text }), 300); return () => clearTimeout(t); }, [text]); // eslint-disable-line react-hooks/exhaustive-deps
  const change = (p: Partial<LabelQuery>) => { setSaid(null); setQ((was) => ({ ...was, ...p })); };
  const next = () => { setSaid(null); top.current?.scrollIntoView({ block: "start" }); void load(q); };

  const items = list?.items ?? [];
  const open = items.filter((r) => !decided.has(r.id));
  const picked = open.filter((r) => ticked.has(r.id));
  const settle = (out: LabelOutcome, back: boolean) => {
    const rows = new Map(out.rows.map((r) => [r.id, r]));
    const gone = new Set(out.skipped.filter((s) => s.why === "gone" || s.why === "changed").map((s) => s.id));
    setDecided((was) => { const now = new Map(was); for (const r of items) if (rows.has(r.id)) { if (back) now.delete(r.id); else now.set(r.id, was.get(r.id) ?? r); } return now; });
    setList((was) => was && { ...was, items: was.items.filter((r) => back || !gone.has(r.id)).map((r) => rows.get(r.id) ?? r) });
    setTicked((was) => new Set([...was].filter((id) => !rows.has(id) && !gone.has(id))));
  };
  const left = (out: LabelOutcome) => {
    const n = new Map<string, number>();
    for (const s of out.skipped) n.set(s.why, (n.get(s.why) ?? 0) + 1);
    return [...n].map(([w, c]) => ` ${notes(c)} left as ${c === 1 ? "it was" : "they were"}: ${SKIPPED[w as keyof typeof SKIPPED]}.`).join("");
  };
  const decide = (rows: LabelRow[], label: string | null) => act(rows.length === 1 ? rows[0]!.id : label ?? "right", async () => {
    setSaid(null);
    const out = await api.decide(set.id, rows.map((r) => ({ id: r.id, seen: r.labels })), label);
    settle(out, false);
    // One note says so itself, in its row.
    if (rows.length === 1 && out.rows.length) return;
    const n = out.rows.length;
    setSaid({ text: `${n ? (label ? `${notes(n)} set to ${nameOf(set, label)}.` : `${notes(n)} marked as right.`) : ""}${left(out)}`.trim(), ids: out.rows.map((r) => r.id) });
  });
  const undo = (ids: string[]) => act("undo", async () => {
    const out = await api.undo(set.id, ids);
    settle(out, true);
    setSaid(ids.length > 1 || out.skipped.length ? { text: `${out.rows.length ? `${notes(out.rows.length)} put back.` : ""}${left(out)}`.trim(), ids: [] } : null);
  });
  const view = VIEWS.find((v) => v.id === q.view)!;
  const filtered = !!(q.label || q.folder !== null || q.q);
  const canConfirm = q.view === "check" || q.view === "recent";
  const right = open.filter((r) => r.labels.length === 1 && r.by !== "person");

  return <div className="space-y-3">
    <div ref={top} className="flex flex-wrap gap-2" role="group" aria-label="Which notes">
      {VIEWS.map((v) => <Chip key={v.id} on={v.id === q.view} onClick={() => change({ view: v.id, folder: null, label: null })}>{`${v.label}${list ? ` ${list.counts[v.id].toLocaleString()}` : ""}`}</Chip>)}
    </div>
    <div className="flex flex-wrap items-center gap-2">
      <input type="search" aria-label="Search titles, senders and folders" placeholder="Title, sender or folder" value={text} maxLength={200} onChange={(e) => setText(e.target.value)} className={`${input} min-w-0 flex-[1_1_12rem]`} />
      <select aria-label="Folder" className={`${input} min-w-0 max-w-full flex-[1_1_9rem]`} value={q.folder ?? "*"} onChange={(e) => change({ folder: e.target.value === "*" ? null : e.target.value })}>
        <option value="*">All folders</option>
        {q.folder !== null && !list?.folders.some((f) => f.folder === q.folder) && <option value={q.folder}>{q.folder || "Top level"}</option>}
        {list?.folders.map((f) => <option key={f.folder} value={f.folder}>{f.folder || "Top level"} ({f.count.toLocaleString()})</option>)}
      </select>
      {(q.view === "recent" || q.view === "person") && <select aria-label="Label" className={`${input} min-w-0`} value={q.label ?? ""} onChange={(e) => change({ label: e.target.value || null })}>
        <option value="">Every label</option>{set.labels.map((l) => <option key={l.tag} value={l.tag}>{l.name}</option>)}
      </select>}
      {q.view === "check" && <select aria-label="Order" className={`${input} min-w-0 max-w-full flex-[1_1_9rem]`} value={q.sort} onChange={(e) => change({ sort: e.target.value as LabelQuery["sort"] })}>
        <option value="sure">Model surest first</option><option value="unsure">Model least sure first</option><option value="new">Newest first</option>
      </select>}
    </div>

    {failed ? <p role="alert">{failed} <button className="focus-ring underline" onClick={() => void load(q)}>Try again</button></p>
      : !list ? <p role="status">Reading your labels…</p>
      : <>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <p className={muted} aria-live="polite">{loading ? "Looking…" : list.count ? `${notes(list.count)}${list.count > items.length && items.length ? `, ${items.length} at a time` : ""}` : filtered ? "Nothing matches." : view.empty}</p>
          <button className="focus-ring min-h-control px-1 text-xs underline disabled:opacity-50" disabled={loading || !!busy} onClick={() => { setSaid(null); void load(q, true); }}>Refresh</button>
        </div>
        {items.length > 0 && <ul aria-label="Notes" aria-busy={loading} className={`rounded-xl border border-[var(--glass-border)] ${loading ? "opacity-60" : ""}`}>
          {items.map((r) => <Row key={r.id} set={set} row={r} decided={decided.has(r.id)} ticked={ticked.has(r.id)} busy={!!busy || loading} working={busy === r.id}
            onTick={(on) => setTicked((was) => { const now = new Set(was); if (on) now.add(r.id); else now.delete(r.id); return now; })}
            onLabel={(l) => void decide([r], l)} onUndo={() => void undo([r.id])} onOpen={() => opener(onOpenNote)(r)} />)}
        </ul>}
        {/* Only at the end, past every note: agreeing with a whole page is for someone who has seen it. */}
        {(items.length > 0 || decided.size > 0) && !picked.length && <div className="flex flex-wrap items-center gap-2">
          {open.length > 0 && <Button size="sm" disabled={!!busy || loading} onClick={() => setTicked(new Set(open.map((r) => r.id)))}>Select {open.length === 1 ? "it" : `all ${Math.min(open.length, atOnce)}`}</Button>}
          {canConfirm && right.length > 0 && <Button size="sm" disabled={!!busy || loading} loading={busy === "right"} onClick={() => void decide(right, null)}>{decided.size ? (right.length === 1 ? "The other one is right" : `The other ${right.length} are right`) : right.length === 1 ? "It is right" : `All ${right.length} are right`}</Button>}
          {(list.more || decided.size > 0) && <Button size="sm" variant={open.length ? "ghost" : "primary"} disabled={!!busy || loading} onClick={next}>{open.length ? "Refresh the list" : list.more ? "Next notes" : "Done"}</Button>}
        </div>}
        {(picked.length > 0 || said?.text || error) && <div className="sticky bottom-0 space-y-2 rounded-xl border border-[var(--glass-border)] bg-[var(--bg-surface)] p-3">
          {said?.text && <p role="status" className="text-xs">{said.text} {said.ids.length > 0 && <button className="focus-ring underline disabled:opacity-50" disabled={!!busy} onClick={() => void undo(said.ids)}>Undo</button>}</p>}
          {error && <p role="alert" className="text-xs">{error}</p>}
          {picked.length > 0 && <div className="flex flex-wrap items-center gap-2"><span className="text-xs">{picked.length} selected</span>
            {set.labels.map((l) => <Button key={l.tag} size="sm" disabled={!!busy || loading} loading={busy === l.tag} onClick={() => void decide(picked, l.tag)}>Set to {l.name}</Button>)}
            <Button size="sm" variant="ghost" disabled={!!busy} onClick={() => setTicked(new Set())}>Clear</Button></div>}
        </div>}
      </>}
  </div>;
}

function Row({ set, row, decided, ticked, busy, working, onTick, onLabel, onUndo, onOpen }: {
  set: LabelSet; row: LabelRow; decided: boolean; ticked: boolean; busy: boolean; working: boolean;
  onTick: (on: boolean) => void; onLabel: (tag: string) => void; onUndo: () => void; onOpen: () => void;
}) {
  const [look, setLook] = useState(false);
  return <li className="space-y-2 border-b border-[var(--glass-border)] px-3 py-2 last:border-b-0">
    <div className="flex items-start gap-2">
      <label className="grid min-h-control min-w-[1.75rem] shrink-0 cursor-pointer place-items-center"><input type="checkbox" aria-label={`Select ${row.title}`} checked={ticked} disabled={decided || busy} onChange={(e) => onTick(e.target.checked)} /></label>
      <div className="min-w-0 flex-1 py-1">
        <button className="focus-ring block max-w-full break-words text-left font-medium hover:underline" aria-expanded={look} onClick={() => setLook(!look)}>{row.title}</button>
        <p className={`${muted} break-words`}>{why(set, row)}</p>
        <p className={`${muted} truncate`} title={row.from ?? row.path}>{row.from ?? row.path.split("/").slice(0, -1).join("/")}</p>
      </div>
    </div>
    <div className="flex flex-wrap items-center gap-2 pl-9" role="group" aria-label={`Label for ${row.title}`}>
      {decided
        ? <><span role="status" className="text-xs font-medium">{row.labels.map((t) => nameOf(set, t)).join(", ")} ✓</span>
            <button className="focus-ring min-h-control px-1 text-xs underline disabled:opacity-50" disabled={busy} aria-label={`Undo: ${row.title}`} onClick={onUndo}>Undo</button></>
        : set.labels.map((l) => {
            const is = row.labels.length === 1 && row.labels[0] === l.tag;
            return <Button key={l.tag} size="sm" disabled={busy} loading={working} aria-label={is ? `${l.name} is right: ${row.title}` : `Change to ${l.name}: ${row.title}`} onClick={() => onLabel(l.tag)}>{is ? `${l.name} is right` : l.name}</Button>;
          })}
    </div>
    {look && <Peek id={row.id} onOpen={onOpen} />}
  </li>;
}

const PEEK = 1200;
/** The beginning of the note, so most can be judged without leaving the list. */
function Peek({ id, onOpen }: { id: string; onOpen: () => void }) {
  const vault = useVaultClient();
  const note = useQuery({ queryKey: ["label-review-peek", id], queryFn: async () => plainText((await vault.getNote(id)).content ?? "", 20_000).trim(), retry: false, staleTime: 60_000 });
  return <div className="ml-9 space-y-2 rounded-lg bg-[var(--glass)] p-3 text-xs">
    {note.isLoading ? <p role="status">Opening…</p> : note.isError ? <p role="alert">Couldn’t open this note.</p>
      : <p className="max-h-64 overflow-y-auto whitespace-pre-wrap break-words" tabIndex={0} aria-label="Beginning of the note">{note.data ? note.data.slice(0, PEEK) + (note.data.length > PEEK ? "…" : "") : "This note has no text."}</p>}
    <button className="focus-ring min-h-control underline" onClick={onOpen}>Open the note</button>
  </div>;
}

/** `scope-work` and `scope-personal` share `scope`; then "work" and "personal" name them. */
export function guessNames(tags: string[]): { prefix: string; names: string[] } {
  const parts = tags.map((t) => t.split(/[-_/]/));
  let same = 0;
  while (tags.length > 1 && parts.every((p) => p.length > same + 1 && p[same] === parts[0]![same])) same++;
  const nice = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);
  return { prefix: parts[0]?.slice(0, same).join("_").toLowerCase().replace(/[^a-z0-9_]/g, "") ?? "", names: parts.map((p) => nice(p.slice(same).join(" "))) };
}

function SetEditor({ host, scope, from, existing, onDone }: { host: HostServices; scope: string; from: Omit<LabelSet, "id"> & { id?: string }; existing: boolean; onDone: (id?: string) => Promise<void> }) {
  const api = host.labelReview!;
  const { busy, error, act } = useWork();
  const [name, setName] = useState(from.name);
  const [labels, setLabels] = useState(from.labels);
  const [prefix, setPrefix] = useState(from.prefix);
  const [own, setOwn] = useState(!!from.prefix);
  const [removing, setRemoving] = useState(false);
  const pick = (tags: string[]) => {
    const guess = guessNames(tags);
    const before = guessNames(labels.map((l) => l.tag));
    // A name the owner typed stays; one that was guessed is guessed again.
    setLabels(tags.map((tag, i) => { const i0 = labels.findIndex((l) => l.tag === tag); return i0 >= 0 && labels[i0]!.name !== before.names[i0] ? labels[i0]! : { tag, name: guess.names[i]! }; }));
    if (!own) setPrefix(guess.prefix);
  };
  const ready = name.trim() && prefix.trim() && labels.length >= 2 && labels.length <= 5 && labels.every((l) => l.name.trim());
  return <section aria-label={existing ? `Change ${from.name}` : "Labels to review"} className="space-y-3 rounded-xl border border-[var(--glass-border)] p-4 text-sm">
    <label className="flex flex-col gap-1.5 text-xs">Name
      <input className={`${input} w-full`} value={name} maxLength={60} placeholder="Work or personal" onChange={(e) => setName(e.target.value)} /></label>
    <Tags host={host} scope={scope} label="Labels: 2 to 5 tags, of which a note should have one" chosen={labels.map((l) => l.tag)} onChange={pick} />
    {labels.map((l, i) => <label key={l.tag} className="flex flex-col gap-1.5 text-xs">What to call {l.tag}
      <input className={`${input} w-full`} value={l.name} maxLength={40} onChange={(e) => setLabels(labels.map((x, j) => (j === i ? { ...x, name: e.target.value } : x)))} /></label>)}
    <label className="flex flex-col gap-1.5 text-xs">Properties start with
      <input className={`${input} w-full`} value={prefix} maxLength={30} placeholder="scope" autoCapitalize="off" autoCorrect="off" spellCheck={false} onChange={(e) => { setOwn(true); setPrefix(e.target.value); }} /></label>
    <p className={muted}>The classifier keeps its verdict in properties like {prefix.trim() || "scope"}_by, {prefix.trim() || "scope"}_confidence and {prefix.trim() || "scope"}_review. Your decisions are saved in the same ones.</p>
    {error && <p role="alert">{error}</p>}
    <div className="flex flex-wrap gap-2">
      {removing ? <><Button size="sm" disabled={!!busy} onClick={() => void act("remove", async () => { await api.remove(from.id!); await onDone(); })}>Yes, stop reviewing these</Button><Button size="sm" onClick={() => setRemoving(false)}>Keep it</Button></>
        : <><Button size="sm" variant="primary" disabled={!ready || !!busy} loading={busy === "save"} onClick={() => void act("save", async () => onDone((await api.save({ id: from.id, name: name.trim(), prefix: prefix.trim(), labels }, existing)).id))}>{existing ? "Save" : "Start reviewing"}</Button>
          <Button size="sm" variant="ghost" disabled={!!busy} onClick={() => void onDone()}>Cancel</Button>
          {existing && <Button size="sm" variant="ghost" disabled={!!busy} onClick={() => setRemoving(true)}>Remove</Button>}</>}
    </div>
    {removing && <p className={muted}>The labels stay on your notes. Decisions you took can no longer be undone here.</p>}
  </section>;
}

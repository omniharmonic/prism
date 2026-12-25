import { useId, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useAgentChatStore } from "../../lib/agent/chatStore";
import { HostServiceError, hostServiceErrorText, type CleanupList, type CleanupPreview, type CleanupRuleDef, type CleanupRuleStatus, type CleanupStatus, type HostServices } from "../../lib/host/services";
import { useUIStore } from "../../app/stores/ui";
import { Button } from "../ui/Button";

const KEPT: Record<string, string> = {
  linked: "linked from another note", tags: "tagged with something else", project: "part of a project", thread: "in a conversation with an important message",
  replied: "in a conversation you replied to from Comms", favourite: "a favorite", shared: "shared", edited: "edited in Prism’s editor", locked: "locked", template: "a template", commented: "commented on", kept: "put back by you before",
  "failed-recent": "a failed job from the last 90 days", "no-date": "without a readable date", "recent-mail": "email from the last 14 days", "open-task": "a task that isn’t finished", subpages: "a page with sub-pages",
};
export const input = "focus-ring min-h-control rounded-lg border border-[var(--glass-border)] bg-[var(--glass)] px-3 text-sm outline-none placeholder:text-[var(--text-muted)]";
export const muted = "text-xs text-[var(--text-secondary)]";
const day = (iso: string) => new Date(iso).toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" });
export const notes = (n: number) => `${n.toLocaleString()} ${n === 1 ? "note" : "notes"}`;
const NEW: CleanupRuleDef = { name: "", tags: [], match: "any", folder: null, days: 30, okTags: [], keepLinked: true, keepProject: true };
const defOf = ({ name, tags, match, folder, days, okTags, keepLinked, keepProject }: CleanupRuleDef): CleanupRuleDef => ({ name, tags, match, folder, days, okTags, keepLinked, keepProject });
/** Everything that decides which notes go: a change here must be looked at again. */
const decides = (d: CleanupRuleDef) => JSON.stringify([[...d.tags].sort(), d.match, d.folder ?? "", d.days, [...d.okTags].sort(), d.keepLinked, d.keepProject]);
/** Kinds of notes people usually mean to keep for good. */
const LASTING = ["organization", "project", "meeting", "transcript", "concept", "decision"];
const summary = (r: CleanupRuleDef) => `Tagged ${r.tags.join(r.match === "all" ? " and " : " or ")}${r.folder ? ` in ${r.folder}` : ""}, older than ${r.days.toLocaleString()} ${r.days === 1 ? "day" : "days"}`;

export function CleanupSettings({ host, onOpenNote }: { host: HostServices; onOpenNote?: () => void }) {
  const audience = useAgentChatStore((s) => s.scope);
  const scope = host.scope?.() ?? audience ?? "";
  const key = ["vault-cleanup", scope];
  const cache = useQueryClient();
  const query = useQuery({ queryKey: key, queryFn: () => host.cleanup!.status(), retry: false, refetchInterval: (q) => (q.state.data?.running ? 1500 : 60_000) });
  /** The rule being made: from nothing, or from a suggestion. */
  const [draft, setDraft] = useState<(CleanupRuleDef & { id?: string }) | null>(null);
  if (query.isLoading) return <p role="status" className="text-sm">Loading clean-up…</p>;
  if (query.isError || !query.data) {
    const denied = query.error instanceof HostServiceError && query.error.status === 403;
    return <p role="alert" className="text-sm">{denied ? "Only the owner of this server can use clean-up." : "Couldn’t load clean-up."} {!denied && <button className="focus-ring underline" onClick={() => void query.refetch()}>Try again</button>}</p>;
  }
  const data = query.data;
  const onStatus = (s: CleanupStatus) => cache.setQueryData(key, s);
  return <div className="space-y-4 text-sm">
    <p className={muted}>Choose which tags to clear out and how old the notes must be. A rule moves them to its own Trash, where you can put them back for {data.trashDays} days. After that they are deleted for good. Notes that are shared, locked, commented on, favorited or edited in Prism’s editor are always kept.</p>
    {data.rules.map((r) => <Rule key={`${scope}:${r.id}`} host={host} scope={scope} rule={r} status={data} onStatus={onStatus} onOpenNote={onOpenNote} />)}
    {draft
      ? <section aria-label="New rule" className="space-y-3 rounded-xl border border-[var(--glass-border)] p-4">
          <h4 className="font-medium">New rule</h4>
          <Editor host={host} scope={scope} from={draft} status={data} onOpenNote={onOpenNote} onCancel={() => setDraft(null)}
            save={async (def, enabled) => { onStatus((await host.cleanup!.create({ ...def, id: draft.id, enabled })).status); setDraft(null); }} />
        </section>
      : <div className="space-y-2">
          <Button size="sm" variant="primary" onClick={() => setDraft(NEW)}>New rule</Button>
          {data.suggestions.length > 0 && <div className="flex flex-wrap items-center gap-2"><span className={muted}>Start from</span>
            {data.suggestions.map((s) => <Button size="sm" key={s.id}  onClick={() => setDraft(s)}>{s.name}</Button>)}</div>}
        </div>}
  </div>;
}

export function useWork() {
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");
  const act = async (name: string, work: () => Promise<void>) => {
    if (busy) return;
    setBusy(name); setError("");
    try { await work(); } catch (e) { setError(hostServiceErrorText(e)); } finally { setBusy(""); }
  };
  return { busy, error, act };
}
export const opener = (onOpenNote?: () => void) => (i: { id: string; title: string }) => { useUIStore.getState().openTab(i.id, i.title, "document"); onOpenNote?.(); };

function Rule({ host, scope, rule, status, onStatus, onOpenNote }: { host: HostServices; scope: string; rule: CleanupRuleStatus; status: CleanupStatus; onStatus: (s: CleanupStatus) => void; onOpenNote?: () => void }) {
  const api = host.cleanup!;
  const { busy, error, act } = useWork();
  const [editing, setEditing] = useState(false);
  const [trash, setTrash] = useState<CleanupList | null>(null);
  const [confirm, setConfirm] = useState<"run" | "remove" | null>(null);
  const [count, setCount] = useState(0);
  const running = status.running?.rule === rule.id ? status.running : null;
  const anyRun = !!status.running;

  const run = () => act("run", async () => { onStatus(await api.run(rule.id)); setConfirm(null); setTrash(null); });
  const showTrash = (offset = 0) => act("trash", async () => {
    const list = await api.trash(rule.id, offset);
    setTrash((was) => (offset && was ? { ...list, items: [...was.items, ...list.items] } : list));
  });
  const restore = (p: { noteId: string } | { rule: string }) => act("restore", async () => {
    onStatus(await api.restore(p));
    setTrash("noteId" in p ? (was) => (was ? { ...was, count: was.count - 1, items: was.items.filter((i) => i.id !== p.noteId) } : was) : null);
  });

  return <section aria-label={rule.name} className="space-y-3 rounded-xl border border-[var(--glass-border)] p-4">
    <div className="flex flex-wrap items-center justify-between gap-2">
      <h4 className="min-w-0 break-words font-medium">{rule.name}</h4>
      <span className={muted}>{!rule.enabled ? "Off" : rule.started ? "On, every night" : "On, waiting for the first clean-up"}</span>
    </div>
    <p className={`${muted} break-words`}>{summary(rule)}</p>

    {editing
      ? <Editor host={host} scope={scope} from={rule} current={rule} status={status} onOpenNote={onOpenNote} onCancel={() => setEditing(false)}
          save={async (def, enabled) => { onStatus(await api.setRule(rule.id, { ...def, enabled })); setEditing(false); }} />
      : <div className="flex flex-wrap gap-2">
          {confirm === "run" ? <><Button size="sm" variant="primary" disabled={!!busy || anyRun} onClick={() => void run()}>Yes, move {notes(count)} to the Trash</Button><Button size="sm" onClick={() => setConfirm(null)}>Not now</Button></>
            : confirm === "remove" ? <><Button size="sm" disabled={!!busy} onClick={() => void act("remove", async () => onStatus(await api.remove(rule.id)))}>Yes, remove this rule</Button><Button size="sm" onClick={() => setConfirm(null)}>Keep it</Button></>
            : <>
              {rule.enabled && !running && <Button size="sm" variant={rule.started ? "secondary" : "primary"} disabled={!!busy || anyRun} loading={busy === "count"} onClick={() => void act("count", async () => { setCount((await api.preview(defOf(rule))).count); setConfirm("run"); })}>Clean up now</Button>}
              <Button size="sm" disabled={!!busy} onClick={() => setEditing(true)}>{rule.enabled ? "Look or change" : "Look and turn on"}</Button>
              {rule.enabled && <Button size="sm" variant="ghost" disabled={!!busy} onClick={() => void act("off", async () => onStatus(await api.setRule(rule.id, { ...defOf(rule), enabled: false })))}>Turn off</Button>}
              {!running && <Button size="sm" variant="ghost" disabled={!!busy || rule.inTrash > 0} onClick={() => setConfirm("remove")}>Remove rule</Button>}
            </>}
        </div>}
    {rule.enabled && !rule.started && !running && !editing && <p className={muted}>Nothing is removed until you choose “Clean up now” once. Then up to {status.maxPerNight.toLocaleString()} notes move each night.</p>}

    {running && <div className="space-y-2" role="status">
      <p>{running.kind === "restore" ? "Putting notes back…" : "Moving notes to the Trash…"} {running.total > 0 && `${running.done.toLocaleString()} of ${running.total.toLocaleString()}`}</p>
      {running.total > 0 && <progress aria-label={`${rule.name} progress`} className="workspace-progress" value={running.done + running.failed} max={running.total} />}
      <Button size="sm" disabled={!!busy} onClick={() => void act("stop", async () => onStatus(await api.stop()))}>Stop</Button>
    </div>}
    {!running && rule.lastRun && <p className={muted}>
      Last clean-up {day(new Date(rule.lastRun.finishedAt ?? rule.lastRun.startedAt).toISOString())}: moved {notes(rule.lastRun.done)}
      {rule.lastRun.failed > 0 && `, left ${rule.lastRun.failed.toLocaleString()} alone because they changed or couldn’t be saved`}
      {rule.lastRun.state === "stopped" && " before it was stopped"}{rule.lastRun.state === "failed" && `. It stopped early: ${rule.lastRun.error ?? "unknown problem"}`}.
    </p>}

    {rule.inTrash > 0 && !running && <div className="space-y-2">
      <div className="flex flex-wrap items-center gap-2">
        <span className="text-xs">{notes(rule.inTrash)} in this Trash</span>
        <Button size="sm" disabled={!!busy} onClick={() => (trash ? setTrash(null) : void showTrash())}>{trash ? "Hide" : "Show"}</Button>
        <Button size="sm" disabled={!!busy || anyRun} onClick={() => void restore({ rule: rule.id })}>Put all back</Button>
      </div>
      <p className={muted}>{!rule.enabled ? "While this rule is off, its Trash is not emptied. " : !rule.started ? "Its Trash is not emptied until the first clean-up. " : ""}The rule can be removed once its Trash is empty.</p>
      {trash && <List label="Notes in the clean-up Trash" list={trash} busy={!!busy} onMore={() => void showTrash(trash.items.length)} action="Put back" onAction={(i) => void restore({ noteId: i.id })} />}
    </div>}
    {error && <p role="alert">{error}</p>}
  </section>;
}

function Editor({ host, scope, from, current, status, save, onCancel, onOpenNote }: {
  host: HostServices; scope: string; from: CleanupRuleDef; current?: CleanupRuleStatus; status: CleanupStatus;
  save: (def: CleanupRuleDef, enabled: boolean) => Promise<void>; onCancel: () => void; onOpenNote?: () => void;
}) {
  const api = host.cleanup!;
  const { busy, error, act } = useWork();
  const [draft, setDraft] = useState(() => defOf(from));
  const [days, setDays] = useState(String(from.days));
  const [found, setFound] = useState<{ of: string; list: CleanupPreview } | null>(null);
  const n = Number(days);
  const validDays = days.trim() !== "" && Number.isInteger(n) && n >= 1 && n <= status.maxDays;
  const def = { ...draft, days: validDays ? n : draft.days, name: draft.name.trim(), folder: draft.folder?.trim() || null };
  const valid = validDays && def.tags.length > 0;
  const of = decides(def);
  const seen = valid && found?.of === of ? found.list : null;
  const set = (p: Partial<CleanupRuleDef>) => setDraft((was) => ({ ...was, ...p }));
  // Only another name needs no second look at a rule that is already on.
  const renamed = !!current?.enabled && of === decides(current);
  const look = (offset = 0) => act("look", async () => {
    const list = await api.preview(def, offset);
    setFound((was) => ({ of, list: offset && was?.of === of ? { ...list, items: [...was.list.items, ...list.items] } : list }));
  });
  const kept = Object.entries(seen?.kept ?? {}).sort((a, b) => b[1] - a[1]);
  const others = Object.entries(seen?.otherTags ?? {}).sort((a, b) => b[1] - a[1]);

  return <div className="space-y-3">
    <label className="flex flex-col gap-1.5 text-xs">Name (optional)
      <input className={`${input} w-full`} value={draft.name} maxLength={100} placeholder={draft.tags.join(", ")} onChange={(e) => set({ name: e.target.value })} /></label>
    <Tags host={host} scope={scope} label="Remove notes tagged" chosen={draft.tags} onChange={(tags) => set({ tags, okTags: draft.okTags.filter((t) => !tags.includes(t)) })} />
    {draft.tags.some((t) => LASTING.includes(t)) && <p className="text-xs">Notes tagged {draft.tags.filter((t) => LASTING.includes(t)).join(" or ")} are usually worth keeping for good. Look closely at the list before you turn this on.</p>}
    {draft.tags.length > 1 && <label className="flex flex-wrap items-center gap-2 text-xs">A note must have
      <select className={input} value={draft.match} onChange={(e) => set({ match: e.target.value as "any" | "all" })}><option value="any">any of these tags</option><option value="all">all of these tags</option></select></label>}
    <label className="flex flex-wrap items-center gap-2 text-xs">Remove when older than
      <input type="number" inputMode="numeric" min={1} max={status.maxDays} value={days} aria-invalid={!validDays} onChange={(e) => setDays(e.target.value)} className={`${input} w-20`} /> days</label>
    {!validDays && <p role="alert" className="text-xs">Choose a whole number from 1 to {status.maxDays.toLocaleString()}.</p>}
    <label className="flex flex-col gap-1.5 text-xs">Only in this folder (optional)
      <input className={`${input} w-full`} value={draft.folder ?? ""} maxLength={500} placeholder="The whole vault" autoCapitalize="off" autoCorrect="off" spellCheck={false} onChange={(e) => set({ folder: e.target.value })} /></label>
    <div><label className="flex min-h-control items-center gap-2 text-xs"><input type="checkbox" checked={draft.keepLinked} onChange={(e) => set({ keepLinked: e.target.checked })} /> Keep notes that other notes link to</label>
    <label className="flex min-h-control items-center gap-2 text-xs"><input type="checkbox" checked={draft.keepProject} onChange={(e) => set({ keepProject: e.target.checked })} /> Keep notes that belong to a project</label></div>
    {draft.okTags.length > 0 && <div className="space-y-1"><p className={muted}>Any other tag keeps a note, except these:</p>
      <Chips tags={draft.okTags} what="Let it keep notes again" onRemove={(t) => set({ okTags: draft.okTags.filter((x) => x !== t) })} /></div>}

    <div className="flex flex-wrap gap-2">
      <Button size="sm" variant={seen || renamed ? "secondary" : "primary"} loading={busy === "look"} disabled={!valid || !!busy} onClick={() => void look()}>Show what it would remove</Button>
      <Button size="sm" variant={seen || renamed ? "primary" : "secondary"} disabled={!(seen || (valid && renamed)) || !!busy} onClick={() => void act("save", () => save(def, true))}>{current?.enabled ? "Save" : "Turn on"}</Button>
      {!current?.enabled && <Button size="sm" variant="ghost" disabled={!valid || !!busy} onClick={() => void act("save", () => save(def, false))}>Save without turning on</Button>}
      <Button size="sm" variant="ghost" disabled={!!busy} onClick={onCancel}>Cancel</Button>
    </div>
    {!seen && !renamed && <p className={muted}>{!def.tags.length ? "Choose a tag to begin." : "Look at what this would remove before you turn it on."}</p>}
    {current?.enabled && !renamed && <p className={muted}>After a change, nothing is removed until you choose “Clean up now” again.</p>}

    {seen && <div className="space-y-2">
      <p aria-live="polite">{seen.count ? `${notes(seen.count)} would move to the Trash, oldest first.` : "Nothing to remove with this rule."}</p>
      {kept.length > 0 && <details className="text-xs" open={!seen.count}><summary className="focus-ring cursor-pointer">{notes(kept.reduce((s, [, v]) => s + v, 0))} this old would be kept</summary>
        <ul className="mt-1 space-y-1 pl-4">{kept.map(([k, v]) => <li key={k}>{v.toLocaleString()} {KEPT[k] ?? k}</li>)}</ul></details>}
      {others.length > 0 && <div className="space-y-1"><p className={muted}>These tags keep notes. Choose the ones that don’t matter, then look again.</p>
        <div className="flex flex-wrap gap-2">{others.slice(0, 30).map(([t, v]) => <Button size="sm" key={t}  disabled={!!busy} aria-label={`Ignore the tag ${t}, on ${notes(v)}`} onClick={() => set({ okTags: [...draft.okTags, t] })}><span className="min-w-0 truncate">{t}</span> <span className="shrink-0 text-[var(--text-secondary)]">{v.toLocaleString()}</span></Button>)}</div></div>}
      <List label="Notes that would be removed" list={seen} busy={!!busy} onMore={() => void look(seen.items.length)} action="Open" onAction={opener(onOpenNote)} />
    </div>}
    {error && <p role="alert">{error}</p>}
  </div>;
}

function Chips({ tags, what, onRemove }: { tags: string[]; what: string; onRemove: (t: string) => void }) {
  return <ul className="flex flex-wrap gap-2">{tags.map((t) => <li key={t} className="min-w-0 max-w-full">
    <Button size="sm" aria-label={`${what}: ${t}`} onClick={() => onRemove(t)}><span className="min-w-0 truncate">{t}</span> <span aria-hidden="true">×</span></Button></li>)}</ul>;
}

export function Tags({ host, scope, label, chosen, onChange }: { host: HostServices; scope: string; label: string; chosen: string[]; onChange: (tags: string[]) => void }) {
  const id = useId();
  const [text, setText] = useState("");
  const all = useQuery({ queryKey: ["vault-cleanup-tags", scope], queryFn: () => host.cleanup!.tags(), retry: false, staleTime: 5 * 60_000 });
  const want = text.trim().replace(/^#/, "").toLowerCase();
  const matches = (all.data?.tags ?? []).filter((t) => !chosen.includes(t.tag) && t.tag.toLowerCase().includes(want))
    .sort((a, b) => Number(b.tag.toLowerCase().startsWith(want)) - Number(a.tag.toLowerCase().startsWith(want))).slice(0, 8);
  const add = (t: string) => { onChange([...chosen, t]); setText(""); };
  return <div className="space-y-2">
    <label htmlFor={id} className="block text-xs">{label}</label>
    {chosen.length > 0 && <Chips tags={chosen} what="Take out" onRemove={(t) => onChange(chosen.filter((x) => x !== t))} />}
    <input id={id} type="search" className={`${input} w-full`} value={text} placeholder={chosen.length ? "Add another tag" : "Search your tags"} autoCapitalize="off" autoCorrect="off" spellCheck={false}
      onChange={(e) => setText(e.target.value)} onKeyDown={(e) => { if (e.key === "Enter" && want) { e.preventDefault(); if (matches[0]) add(matches[0].tag); } }} />
    {(want || !chosen.length) && <div className="flex flex-wrap gap-2">
      {matches.map((t) => <Button size="sm" key={t.tag}  aria-label={`Add ${t.tag}, on ${notes(t.count)}`} onClick={() => add(t.tag)}><span className="min-w-0 truncate">{t.tag}</span> <span className="shrink-0 text-[var(--text-secondary)]">{t.count.toLocaleString()}</span></Button>)}
      {all.isLoading && <span role="status" className={muted}>Loading tags…</span>}
      {all.isError && <span role="alert" className="text-xs">Couldn’t load your tags. <button className="focus-ring underline" onClick={() => void all.refetch()}>Try again</button></span>}
      {all.data && !matches.length && <span className={muted}>No tag matches.</span>}
    </div>}
  </div>;
}

function List({ label, list, busy, onMore, action, onAction }: { label: string; list: CleanupList; busy: boolean; onMore: () => void; action: string; onAction: (i: CleanupList["items"][number]) => void }) {
  if (!list.items.length) return null;
  return <div className="space-y-2">
    <ul aria-label={label} tabIndex={0} className="focus-ring max-h-64 overflow-y-auto rounded-lg border border-[var(--glass-border)]">
      {list.items.map((i) => <li key={i.id} className="flex items-center gap-2 border-b border-[var(--glass-border)] px-3 py-1 text-xs last:border-b-0">
        <span className="min-w-0 flex-1 truncate" title={i.path}>{i.title}</span>
        <span className="shrink-0 text-[var(--text-secondary)]">{day(i.at)}</span>
        <button className="focus-ring min-h-control shrink-0 px-2 underline disabled:opacity-50" disabled={busy} aria-label={`${action}: ${i.title}`} onClick={() => onAction(i)}>{action}</button>
      </li>)}
    </ul>
    {list.more && <Button size="sm" disabled={busy} onClick={onMore}>Show more ({(list.count - list.items.length).toLocaleString()} left)</Button>}
  </div>;
}

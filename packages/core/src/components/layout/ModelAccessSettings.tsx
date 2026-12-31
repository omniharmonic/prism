import { useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useAgentChatStore } from "../../lib/agent/chatStore";
import { HostServiceError, type HostServices, type ModelAccess, type ModelAccessPolicy, type ModelAccessReport, type ModelAccessStatus, type ModelRef } from "../../lib/host/services";
import { Button } from "../ui/Button";
import { Tags, input, muted, notes, opener, useWork } from "./CleanupSettings";

/**
 * Model access (docs/model-access.md): which notes each AI may see, by any of the owner's tags. One
 * page: a choice per AI, Save, and below it what the choices would have held back. For now it only
 * watches, and says so: nobody should take this for a lock that is on.
 */
const ANY = "*";
const same = (a: ModelRef, b: ModelRef) => a.provider === b.provider && a.model === b.model;
const count = (n: number, one: string, many: string) => `${n.toLocaleString()} ${n === 1 ? one : many}`;
/** "local/qwen-4-q4" is "qwen-4-q4": the maker in front says nothing here. */
const short = (model: string) => model.split("/").pop() || model;
/** What is added later sees nothing until the owner says otherwise. What is there now starts as it is: everything. */
const start = (data: ModelAccessStatus): ModelAccessPolicy =>
  ({ watching: true, rules: data.ais.map((a) => ({ provider: a.provider, model: ANY, access: "all" })), other: { only: [] }, privateChats: { about: null, keepOn: null } });

export function ModelAccessSettings({ host, onOpenNote }: { host: HostServices; onOpenNote?: () => void }) {
  const audience = useAgentChatStore((s) => s.scope);
  const scope = host.scope?.() ?? audience ?? "";
  const key = ["model-access", scope];
  const cache = useQueryClient();
  const query = useQuery({ queryKey: key, queryFn: () => host.modelAccess!.status(), retry: false });
  if (query.isLoading) return <p role="status" className="text-sm">Loading…</p>;
  if (query.isError || !query.data) {
    const status = query.error instanceof HostServiceError ? query.error.status : 0;
    if (status === 404) return <p role="alert" className="text-sm">This is for the Omni assistant. Your Prism Server doesn’t have Omni turned on, or needs an update.</p>;
    return <p role="alert" className="text-sm">{status === 403 ? "Only the owner of this server can choose what each AI may see." : "Couldn’t load model access."} {status !== 403 && <button className="focus-ring underline" onClick={() => void query.refetch()}>Try again</button>}</p>;
  }
  const data = query.data;
  // An app can be newer than the server it talks to.
  if (!data.ais) return <p role="alert" className="text-sm">Model access needs a newer Prism Server. Update the server first.</p>;
  const save = async (p: ModelAccessPolicy) => {
    const got = await host.modelAccess!.save(p);
    cache.setQueryData<ModelAccessStatus>(key, (was) => was && { ...was, policy: got.policy });
    await cache.invalidateQueries({ queryKey: [...key, "report"] });
    return got.policy;
  };
  return <div className="space-y-6 text-sm">
    <Choices key={scope} host={host} scope={scope} data={data} save={save} />
    {data.policy && <Found host={host} queryKey={[...key, "report"]} names={(m) => nameOf(data, m)} onOpenNote={onOpenNote} />}
  </div>;
}

/** A provider with one model goes by that model's name, one with several by its own. */
function nameOf(data: ModelAccessStatus, m: ModelRef): string {
  if (m.model !== ANY) return short(m.model);
  const ai = data.ais.find((a) => a.provider === m.provider);
  return ai?.models.length === 1 ? short(ai.models[0]!) : ai?.name ?? m.provider;
}
const unfinished = (a: ModelAccess, picked: boolean) => a !== "all" && ("only" in a ? picked && !a.only.length : !a.except.length);

function Choices({ host, scope, data, save }: { host: HostServices; scope: string; data: ModelAccessStatus; save: (p: ModelAccessPolicy) => Promise<ModelAccessPolicy> }) {
  const [p, setP] = useState(() => data.policy ?? start(data));
  const [last, setLast] = useState(data.policy);
  /** AIs set to "Only some notes" and not yet given a tag: until then that is not the same as seeing nothing. */
  const [picking, setPicking] = useState<Set<string>>(new Set());
  const [said, setSaid] = useState("");
  const { busy, error, act } = useWork();
  const id = (m: ModelRef) => `${m.provider}:${m.model}`;
  const rule = (m: ModelRef) => p.rules.find((r) => same(r, m));
  const change = (next: ModelAccessPolicy) => { setP(next); setSaid(""); };
  const setRule = (m: ModelRef, access: ModelAccess | null, pick = false) => {
    setPicking((was) => { const now = new Set(was); if (pick) now.add(id(m)); else now.delete(id(m)); return now; });
    if (m.provider === "") return change({ ...p, other: access! });
    const at = p.rules.findIndex((r) => same(r, m));
    const mine = access === null ? [] : [{ ...m, access }];
    change({ ...p, rules: at < 0 ? [...p.rules, ...mine] : [...p.rules.slice(0, at), ...mine, ...p.rules.slice(at + 1)] });
  };
  const LATER: ModelRef = { provider: "", model: "" };
  // What there is now, then what only a rule still names.
  const providers = [...data.ais, ...[...new Set(p.rules.map((r) => r.provider))].filter((x) => !data.ais.some((a) => a.provider === x)).map((x) => ({ provider: x, name: x, models: [] as string[] }))];
  const gone = (a: { provider: string; models: string[] }) => p.rules.filter((r) => r.provider === a.provider && r.model !== ANY && !a.models.includes(r.model)).map((r) => r.model);
  const open: Array<{ m: ModelRef; name: string; hint: string; access: ModelAccess; own?: boolean }> = [];
  for (const a of providers) {
    const m = { provider: a.provider, model: ANY };
    const all = rule(m);
    const singles = [...a.models, ...gone(a)].filter((x) => rule({ provider: a.provider, model: x }));
    if (all || a.models.length) open.push({ m, name: nameOf(data, m), access: all?.access ?? p.other,
      hint: !all ? "New. Same as “Any AI you add later” until you choose" : a.models.length > 1 ? `${singles.length ? "All its other models" : "All its models"}: ${a.models.filter((x) => !singles.includes(x)).map(short).join(", ")}` : a.models.length ? a.name : "Not in use any more" });
    for (const x of singles) open.push({ m: { provider: a.provider, model: x }, name: short(x), hint: `${a.name}, set by itself`, access: rule({ provider: a.provider, model: x })!.access, own: true });
  }
  open.push({ m: LATER, name: "Any AI you add later", hint: "Until you choose for it", access: p.other });
  const missing = open.find((r) => unfinished(r.access, picking.has(id(r.m))));
  const apart = data.ais.filter((a) => a.models.length > 1).flatMap((a) => a.models.filter((x) => !rule({ provider: a.provider, model: x })).map((x) => ({ provider: a.provider, model: x })));
  const fresh = !last;
  const dirty = JSON.stringify(p) !== JSON.stringify(last);
  const store = (next: ModelAccessPolicy, what: string) => act("save", async () => { const got = await save(next); setP(got); setLast(got); setSaid(what); });
  const pc = p.privateChats;
  return <form className="space-y-4" onSubmit={(e) => { e.preventDefault(); if (missing) return setSaid(`Add a tag for ${missing.name} first.`); void store(p, "Saved."); }}>
    <div className="space-y-1">
      <p role="status" className="font-medium">{!last ? "Not set up yet. Every AI can open every note." : last.watching ? "Only watching. Every AI can still open every note." : "Off. Every AI can open every note, and nothing is recorded."}</p>
      <p className={muted}>{last?.watching || !last ? `Prism notes which notes each AI was shown and compares that with your choices, so you can see what they would hold back. It keeps ids and tags for ${data.keepDays} days, never the text.` : "Turn watching on to see what your choices would hold back."}</p>
    </div>
    <div className="divide-y divide-[var(--glass-border)] rounded-xl border border-[var(--glass-border)]">
      {open.map((r) => <Choice key={id(r.m)} host={host} scope={scope} name={r.name} hint={r.hint} access={r.access} picking={picking.has(id(r.m))}
        onChange={(a, pick) => setRule(r.m, a, pick)} onRemove={r.own ? () => setRule(r.m, null) : undefined} />)}
    </div>
    {apart.length > 0 && <label className="flex flex-wrap items-center gap-2"><span className={muted}>One model needs its own choice?</span>
      <select className={`${input} min-w-0 max-w-full`} value="" onChange={(e) => { const m = apart.find((x) => id(x) === e.target.value); if (m) setRule(m, rule({ provider: m.provider, model: ANY })?.access ?? p.other); }}>
        <option value="">Choose a model</option>{apart.map((m) => <option key={id(m)} value={id(m)}>{short(m.model)}</option>)}</select></label>}
    {data.auto && <fieldset className="space-y-3 rounded-xl border border-[var(--glass-border)] px-4 py-3">
      <legend className="sr-only">Private conversations</legend>
      <label className="block space-y-1"><span className="font-medium">What counts as private in a conversation</span>
        <span className={`${muted} block`}>When a conversation is on Auto and touches on this, it stays on the AI you choose. This part works as soon as you save.</span>
        <textarea rows={2} maxLength={500} className={`${input} h-auto w-full py-2`} value={pc.about ?? data.auto.about} onChange={(e) => change({ ...p, privateChats: { ...pc, about: e.target.value } })} /></label>
      <label className="flex flex-wrap items-center justify-between gap-2"><span>Keep those on</span>
        <select className={`${input} min-w-0 max-w-full`} value={(() => { const k = pc.keepOn ?? data.auto.keepOn; return k ? id(k) : ""; })()} onChange={(e) => change({ ...p, privateChats: { ...pc, keepOn: data.auto!.choices.find((c) => id(c) === e.target.value) ?? null } })}>
          {!data.auto.keepOn && <option value="">Choose an AI</option>}{data.auto.choices.map((c) => <option key={id(c)} value={id(c)}>{short(c.model)}</option>)}</select></label>
    </fieldset>}
    {error && <p role="alert">{error}</p>}
    <div className="flex flex-wrap items-center gap-2">
      <Button size="sm" variant="primary" type="submit" disabled={!!busy || (!fresh && !dirty)} loading={busy === "save"}>{fresh ? "Save and start watching" : "Save"}</Button>
      {!fresh && dirty && <Button size="sm" variant="ghost" type="button" disabled={!!busy} onClick={() => { setP(last!); setPicking(new Set()); setSaid(""); }}>Undo changes</Button>}
      {!fresh && !dirty && <Button size="sm" variant="ghost" type="button" disabled={!!busy} onClick={() => void store({ ...p, watching: !p.watching }, "")}>{p.watching ? "Stop watching" : "Start watching"}</Button>}
      <span className={muted} aria-live="polite">{said}</span>
    </div>
  </form>;
}

function Choice({ host, scope, name, hint, access, picking, onChange, onRemove }: { host: HostServices; scope: string; name: string; hint: string; access: ModelAccess; picking: boolean; onChange: (a: ModelAccess, picking?: boolean) => void; onRemove?: () => void }) {
  const tags = access === "all" ? [] : "only" in access ? access.only : access.except;
  const kind = access === "all" ? "all" : "except" in access ? "except" : tags.length || picking ? "only" : "none";
  return <fieldset className="space-y-3 px-4 py-3">
    <legend className="sr-only">{name}</legend>
    <div className="flex flex-wrap items-center justify-between gap-2">
      <div className="min-w-0 flex-[1_1_10rem]"><div className="break-words font-medium">{name}</div><div className={`${muted} break-words`}>{hint} {onRemove && <button type="button" className="focus-ring underline" aria-label={`Remove the choice for ${name}`} onClick={onRemove}>Remove</button>}</div></div>
      <select aria-label={`${name} may see`} className={input} value={kind} onChange={(e) => {
        const to = e.target.value;
        // The tags stay when the owner only turns the choice round.
        if (to === "all") onChange("all"); else if (to === "none") onChange({ only: [] }); else if (to === "only") onChange({ only: tags }, true); else onChange({ except: tags });
      }}>
        <option value="all">Sees everything</option><option value="except">Everything except…</option><option value="only">Only…</option><option value="none">Sees nothing</option>
      </select>
    </div>
    {(kind === "only" || kind === "except") && <div className="space-y-2">
      <Tags host={host} scope={scope} label={kind === "only" ? "Only notes tagged" : "Everything except notes tagged"} chosen={tags} onChange={(t) => onChange(kind === "only" ? { only: t } : { except: t }, kind === "only")} />
      <p className={muted}>{kind === "only" ? "Notes without one of these tags stay hidden." : "Notes you haven’t tagged can still be seen."}</p>
    </div>}
  </fieldset>;
}

function Found({ host, queryKey, names, onOpenNote }: { host: HostServices; queryKey: string[]; names: (m: ModelRef) => string; onOpenNote?: () => void }) {
  const q = useQuery({ queryKey, queryFn: () => host.modelAccess!.report(), retry: false });
  if (q.isLoading) return <p role="status">Counting…</p>;
  if (!q.data) return <p role="alert">Couldn’t load what was seen. <button className="focus-ring underline" onClick={() => void q.refetch()}>Try again</button></p>;
  const r = q.data;
  return <section aria-label="What was seen" className="space-y-3">
    <div className="flex flex-wrap items-center justify-between gap-2"><h4 className="font-medium">The last {r.days} days</h4><button className="focus-ring min-h-control px-1 text-xs underline" onClick={() => void q.refetch()}>Refresh</button></div>
    {!r.models.length && <p className={muted}>Nothing recorded yet. Ask your assistant something, then look again.</p>}
    {r.models.map((m) => <Seen key={`${m.provider}:${m.model}`} m={m} name={m.model ? names(m) : "Unknown AI"} />)}
    {r.leftOut && <div className="space-y-1 rounded-xl border border-[var(--glass-border)] px-4 py-3">
      <h4 className="font-medium">Answers without your private notes</h4>
      <p>{r.leftOut.answers ? `${count(r.leftOut.answers, "answer", "answers")} came near notes its AI may not see. In ${r.leftOut.offered.toLocaleString()}, the question was about them, which is when Omni offers to ask your private AI.` : "None yet."}</p>
      {r.leftOut.chats.length > 0 && <ul aria-label="Conversations where Omni would offer it" className="list-disc pl-5">{r.leftOut.chats.map((c) => <li key={c.id} className="break-words">{c.title ?? "An untitled conversation"}</li>)}</ul>}
    </div>}
    {r.examples.length > 0 && <div className="space-y-2">
      <h4 className="font-medium">Would have been held back</h4>
      <ul aria-label="Would have been held back" className="divide-y divide-[var(--glass-border)] rounded-xl border border-[var(--glass-border)]">
        {r.examples.map((e) => <li key={`${e.kind}:${e.id}:${e.model}`} className="space-y-1 px-4 py-3">
          {e.kind === "note" ? <button className="focus-ring break-words text-left underline" onClick={() => opener(onOpenNote)({ id: e.id, title: e.title ?? "Note" })}>{e.title ?? "A note that is gone"}</button> : <span className="break-words">Conversation: {e.title ?? "from outside the app"}</span>}
          <div className={`${muted} break-words`}>{e.unsorted ? "Nobody knows what is in it" : e.private ? "Private" : e.tags.length ? `Tagged ${e.tags.slice(0, 4).join(", ")}${e.tags.length > 4 ? ` and ${e.tags.length - 4} more` : ""}` : "No tags"}. Would be hidden from {e.model ? names(e) : "an unknown AI"}</div>
        </li>)}
      </ul>
    </div>}
  </section>;
}

function Seen({ m, name }: { m: ModelAccessReport["models"][number]; name: string }) {
  const held = [
    m.notesHeld && `${notes(m.notesHeld)} of ${m.notes.toLocaleString()} it opened`,
    m.turnsHeld && `${count(m.turnsHeld, "answer", "answers")} in a conversation it may not see`,
    m.turnsUnsorted && `${count(m.turnsUnsorted, "answer", "answers")} in a conversation nobody watched from the start`,
    m.chatsHeld && `${count(m.chatsHeld, "earlier conversation", "earlier conversations")} it found by searching`,
  ].filter(Boolean) as string[];
  return <div className="space-y-1 rounded-xl border border-[var(--glass-border)] px-4 py-3">
    <div className="flex flex-wrap justify-between gap-2"><span className="min-w-0 break-words font-medium">{name}</span><span className={muted}>{count(m.turns, "answer", "answers")}, {notes(m.notes)}</span></div>
    {m.access === "all" ? <p className={muted}>May see everything.</p> : held.length ? <><p>Would have been held back:</p><ul className="list-disc pl-5">{held.map((h) => <li key={h}>{h}</li>)}</ul></> : <p>Nothing would have been held back.</p>}
    {m.notesUnknown > 0 && <p className={muted}>{notes(m.notesUnknown)} couldn’t be checked.</p>}
    {m.tools.length > 0 && <p className={`${muted} break-words`}>Prism can’t tell what these tools showed: {m.tools.map((t) => `${t.name} (${t.count.toLocaleString()})`).join(", ")}.</p>}
  </div>;
}

/**
 * People review — the server owner's screen for the decisions the identity layer
 * leaves to a person (the "people-review" virtual tab; opened from ⌘K and the People
 * workspace header, for the server owner only):
 *
 *  - Merges: agents' merge recommendations (with their reasoning) and the detected
 *    duplicate pairs. A merge is always previewed first (a dry run that writes nothing),
 *    names the note that stays, and is confirmed in a dialog.
 *  - Not the same person: one click rules a pair out; it stops being offered. Undo here.
 *  - Review queue: link an identity key to a person, or dismiss it — optionally for every
 *    row with the same key.
 *
 * Server: routes/people-admin.ts; client: lib/people/reviewClient.ts.
 */
import { LoadingRows } from "../ui/Skeleton";
import { useCallback, useEffect, useMemo, useState } from "react";
import { ExternalLink, GitMerge, UserX, Undo2, X } from "lucide-react";
import { Tabs } from "../ui/Tabs";
import { Button } from "../ui/Button";
import { askConfirm } from "../ui/ConfirmDialog";
import { useVaultClient } from "../../data/VaultClientContext";
import { useUIStore } from "../../app/stores/ui";
import type { Note } from "../../lib/types";
import type { PersonSummary } from "../../data/VaultClient";
import type { RendererProps } from "../renderers/RendererProps";
import { formatDate } from "../../lib/datetime/format";
import {
  EVIDENCE_LABEL,
  mergeItems,
  peopleReviewApi,
  PeopleReviewError,
  type CandidatesPage,
  type DuplicatesPage,
  type MergeItem,
  type MergeResponse,
  type NotDuplicate,
  type PeopleRefs,
  type PeopleReviewApi,
  type ReviewCandidate,
} from "../../lib/people/reviewClient";
import "./people-review.css";

type View = "merges" | "not-same" | "queue";
const errorText = (e: unknown) => (e instanceof PeopleReviewError ? e.message : e instanceof Error ? e.message : String(e));
const nameOf = (refs: PeopleRefs, id: string) => refs[id]?.name ?? id;

export default function PeopleReview(props: Partial<RendererProps> & { api?: PeopleReviewApi }) {
  const api = useMemo(() => props.api ?? peopleReviewApi(), [props.api]);
  const [view, setView] = useState<View>("merges");
  const [dups, setDups] = useState<DuplicatesPage | null>(null);
  const [ruled, setRuled] = useState<{ pairs: NotDuplicate[]; people: PeopleRefs } | null>(null);
  const [queue, setQueue] = useState<CandidatesPage | null>(null);
  const [error, setError] = useState("");
  const [forbidden, setForbidden] = useState(false);

  const fail = useCallback((e: unknown) => {
    if (e instanceof PeopleReviewError && e.status === 403 && e.code === "forbidden") setForbidden(true);
    setError(errorText(e));
  }, []);
  const loadDups = useCallback(() => api.duplicates().then(setDups, fail), [api, fail]);
  const loadRuled = useCallback(() => api.notDuplicates().then(setRuled, fail), [api, fail]);
  const loadQueue = useCallback(() => api.candidates().then(setQueue, fail), [api, fail]);
  useEffect(() => {
    void loadDups();
    void loadRuled();
    void loadQueue();
  }, [loadDups, loadRuled, loadQueue]);

  if (forbidden)
    return (
      <section className="prism-people-review" aria-label="People review">
        <p role="alert" className="prism-review-empty">Only the server owner can review people.</p>
      </section>
    );

  const items = dups ? mergeItems(dups) : [];
  const tabs = [
    { id: "merges", label: `Merges${dups ? ` (${items.length})` : ""}` },
    { id: "not-same", label: `Not the same person${ruled ? ` (${ruled.pairs.length})` : ""}` },
    { id: "queue", label: `Review queue${queue ? ` (${queue.open.total})` : ""}` },
  ];
  return (
    <section className="prism-people-review" aria-label="People review" data-testid="people-review">
      <header className="prism-review-head">
        <h1>People review</h1>
        <p>Decide which person notes are the same human, and which identities belong to whom. Nothing changes until you confirm.</p>
      </header>
      <Tabs tabs={tabs} activeTab={view} onChange={(id) => setView(id as View)} />
      {error && (
        <div role="alert" className="prism-review-error">
          <span>{error}</span>
          <button type="button" className="focus-ring" aria-label="Dismiss message" onClick={() => setError("")}>
            <X size={14} />
          </button>
        </div>
      )}
      <div role="tabpanel" className="prism-review-panel">
        {view === "merges" && (
          <Merges
            api={api}
            page={dups}
            items={items}
            onChanged={() => {
              void loadDups();
              void loadRuled();
            }}
            onError={fail}
          />
        )}
        {view === "not-same" && <NotSame api={api} data={ruled} onChanged={() => { void loadRuled(); void loadDups(); }} onError={fail} />}
        {view === "queue" && <Queue api={api} page={queue} setPage={setQueue} onChanged={() => void loadQueue()} onError={fail} />}
      </div>
    </section>
  );
}

// ── merges ───────────────────────────────────────────────────────────────────

function Merges({ api, page, items, onChanged, onError }: { api: PeopleReviewApi; page: DuplicatesPage | null; items: MergeItem[]; onChanged: () => void; onError: (e: unknown) => void }) {
  const [open, setOpen] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  if (!page) return <LoadingRows label="Loading duplicates…" rows={5} icons className="p-6" />;
  if (!items.length) return <p className="prism-review-empty">No duplicates or merge suggestions to review.</p>;
  const refs: PeopleRefs = { ...page.people };
  for (const p of page.pairs) for (const x of [p.a, p.b]) refs[x.id] ??= { name: x.name, path: x.path, merged: false };

  const act = async (key: string, run: () => Promise<unknown>) => {
    setBusy(key);
    try {
      await run();
      onChanged();
    } catch (e) {
      onError(e);
    } finally {
      setBusy(null);
    }
  };
  return (
    <ul className="prism-review-list" aria-label="Merge decisions">
      {items.map((it) => {
        const [a, b] = it.personIds;
        const expanded = open === it.key;
        return (
          <li key={it.key} className="prism-review-card" data-testid="merge-item">
            <div className="prism-review-card-head">
              <div className="min-w-0">
                <h2>
                  {nameOf(refs, a)} <span aria-hidden="true">·</span><span className="sr-only">and</span> {nameOf(refs, b)}
                </h2>
                <p className="prism-review-meta">
                  {it.pair ? (
                    <>
                      <span className={`prism-review-strength is-${it.pair.strength}`}>{it.pair.strength}</span>{" "}
                      {it.pair.evidence.map((e) => EVIDENCE_LABEL[e] ?? e).join(", ")}
                    </>
                  ) : (
                    "Not a detected duplicate — they share no identity the server can see."
                  )}
                </p>
              </div>
            </div>
            {it.recommendation && (
              <blockquote className="prism-review-rationale" aria-label="Agent's reasoning">
                <p className="prism-review-meta">
                  Suggested by an agent · keep {nameOf(refs, it.recommendation.canonicalId)} · confidence {Math.round(it.recommendation.confidence * 100)}%
                </p>
                <p>{it.recommendation.rationale}</p>
              </blockquote>
            )}
            <div className="prism-review-actions">
              <Button size="sm" variant={expanded ? "ghost" : "secondary"} icon={<GitMerge size={14} />} onClick={() => setOpen(expanded ? null : it.key)} aria-expanded={expanded}>
                {expanded ? "Close comparison" : "Compare and merge…"}
              </Button>
              <Button size="sm" icon={<UserX size={14} />} loading={busy === `ns:${it.key}`} onClick={() => act(`ns:${it.key}`, () => api.markNotDuplicate(it.personIds))}>
                Not the same person
              </Button>
              {it.recommendation && (
                <Button size="sm" variant="ghost" loading={busy === `d:${it.key}`} onClick={() => act(`d:${it.key}`, () => api.dismissRecommendation(it.recommendation!.id))}>
                  Dismiss suggestion
                </Button>
              )}
            </div>
            {expanded && <MergeCompare api={api} item={it} refs={refs} onMerged={() => { setOpen(null); onChanged(); }} onError={onError} />}
          </li>
        );
      })}
    </ul>
  );
}

const HIDDEN_FIELD = /^(prism_|gov_|_)/;
function fieldText(v: unknown): string {
  if (v === null || v === undefined || v === "") return "";
  if (typeof v === "string") return v;
  if (typeof v === "number" || typeof v === "boolean") return String(v);
  if (Array.isArray(v)) return v.map(fieldText).filter(Boolean).join(", ");
  if (typeof v === "object") return Object.entries(v as Record<string, unknown>).map(([k, x]) => `${k}: ${fieldText(x)}`).filter((s) => !s.endsWith(": ")).join(", ");
  return "";
}
const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
function plainExcerpt(content: string): string {
  // Linear tag strip for a short preview (no regex over the whole body: the body is cut first).
  const head = content.slice(0, 4000);
  let out = "";
  let inTag = false;
  for (const ch of head) {
    if (ch === "<") inTag = true;
    else if (ch === ">") { inTag = false; out += " "; }
    else if (!inTag) out += ch;
  }
  return clip(out.replace(/\s+/g, " ").trim(), 320);
}

function MergeCompare({ api, item, refs, onMerged, onError }: { api: PeopleReviewApi; item: MergeItem; refs: PeopleRefs; onMerged: () => void; onError: (e: unknown) => void }) {
  const client = useVaultClient();
  const openTab = useUIStore((s) => s.openTab);
  const [notes, setNotes] = useState<Record<string, Note | null>>({});
  const [keep, setKeep] = useState(item.suggestedCanonicalId);
  const [preview, setPreview] = useState<MergeResponse | null>(null);
  const [same, setSame] = useState(false);
  const [busy, setBusy] = useState<"preview" | "merge" | null>(null);
  const [result, setResult] = useState<MergeResponse | null>(null);

  useEffect(() => {
    let live = true;
    for (const id of item.personIds)
      client.getNote(id).then(
        (n) => live && setNotes((m) => ({ ...m, [id]: n })),
        () => live && setNotes((m) => ({ ...m, [id]: null })),
      );
    return () => { live = false; };
  }, [client, item.personIds]);

  const choose = (id: string) => {
    setKeep(id);
    setPreview(null); // a new survivor needs a new preview
    setSame(false);
    setResult(null);
  };
  const runPreview = async () => {
    setBusy("preview");
    setResult(null);
    try {
      setPreview(await api.previewMerge(item.personIds, keep));
    } catch (e) {
      onError(e);
    } finally {
      setBusy(null);
    }
  };
  const runMerge = async () => {
    if (!preview) return;
    const { canonicalUpdatedAt, secondaryUpdatedAt } = preview.merge.expect;
    if (!canonicalUpdatedAt || !secondaryUpdatedAt) return onError(new Error("The vault gave no version for one of the notes; this merge cannot be checked. Reload and try again."));
    const gone = item.personIds.find((x) => x !== keep)!;
    const ok = await askConfirm({
      title: "Merge these person notes?",
      body: `${nameOf(refs, keep)} stays. ${nameOf(refs, gone)} becomes a pointer to it, and ${preview.merge.outbound + preview.merge.inbound} links move. This is not easily undone.`,
      confirm: "Merge",
      danger: true,
    });
    if (!ok) return;
    setBusy("merge");
    try {
      const r = await api.merge(item.personIds, keep, { canonicalUpdatedAt, secondaryUpdatedAt }, preview.requiresConfirmUnrelated && same);
      setResult(r);
      if (r.merge.complete) onMerged();
      else setPreview(null);
    } catch (e) {
      onError(e);
      setPreview(null);
    } finally {
      setBusy(null);
    }
  };

  const m = preview?.merge;
  const gained = m ? Object.entries(m.identities).filter(([, n]) => n > 0) : [];
  return (
    <div className="prism-review-compare" data-testid="merge-compare">
      <fieldset className="prism-review-columns">
        <legend className="sr-only">Which note stays</legend>
        {item.personIds.map((id) => {
          const n = notes[id];
          const fields = n ? Object.entries(n.metadata ?? {}).filter(([k, v]) => !HIDDEN_FIELD.test(k) && fieldText(v)) : [];
          const links = item.pair ? (item.pair.a.id === id ? item.pair.a.links : item.pair.b.links) : null;
          return (
            <div key={id} className={`prism-review-column${keep === id ? " is-kept" : ""}`} data-testid="merge-column">
              <label className="prism-review-keep">
                <input type="radio" name={`keep-${item.key}`} checked={keep === id} onChange={() => choose(id)} />
                <span>{keep === id ? "Stays" : "Keep this note"}</span>
              </label>
              <h3>{nameOf(refs, id)}</h3>
              <p className="prism-review-meta">{refs[id]?.path ?? n?.path ?? id}</p>
              {n === undefined && <p role="status" className="prism-review-meta">Loading…</p>}
              {n === null && <p className="prism-review-meta">This note could not be read.</p>}
              {n && (
                <dl className="prism-review-fields">
                  {links !== null && (<><dt>Links</dt><dd>{links}</dd></>)}
                  {n.updatedAt && (<><dt>Updated</dt><dd>{formatDate(new Date(n.updatedAt), { year: "numeric", month: "short", day: "numeric" })}</dd></>)}
                  {fields.slice(0, 24).map(([k, v]) => (
                    <div key={k} className="contents">
                      <dt>{k}</dt>
                      <dd>{clip(fieldText(v), 160)}</dd>
                    </div>
                  ))}
                </dl>
              )}
              {n && plainExcerpt(n.content) && <p className="prism-review-excerpt">{plainExcerpt(n.content)}</p>}
              <Button size="sm" variant="ghost" icon={<ExternalLink size={14} />} onClick={() => openTab(id, nameOf(refs, id), "document")}>
                Open note
              </Button>
            </div>
          );
        })}
      </fieldset>

      <div className="prism-review-preview" aria-live="polite">
        {!preview && !result && (
          <Button size="sm" loading={busy === "preview"} onClick={runPreview}>
            Preview merge
          </Button>
        )}
        {m && (
          <div data-testid="merge-preview">
            <p>
              <strong>{nameOf(refs, keep)}</strong> stays; {nameOf(refs, m.secondaryId)} becomes a pointer to it.
            </p>
            <ul className="prism-review-summary">
              <li>{m.outbound + m.inbound} links move ({m.alreadyPresent} already there)</li>
              <li>{gained.length ? `Gains ${gained.map(([k, n]) => `${n} ${k}`).join(", ")}` : "Gains no new identities"}</li>
              <li>{m.notesToWrite} notes will be written</li>
              {m.bodySkippedLive && <li>One note is open in the editor; its text is not copied this time.</li>}
            </ul>
            {preview.warnings?.map((w) => (
              <p key={w} role="alert" className="prism-review-warning">{w}</p>
            ))}
            {preview.blocked && <p role="alert" className="prism-review-warning">Your own person note can only be the one that stays.</p>}
            {preview.requiresConfirmUnrelated && !preview.blocked && (
              <label className="prism-review-check">
                <input type="checkbox" checked={same} onChange={(e) => setSame(e.target.checked)} />
                <span>They are the same person</span>
              </label>
            )}
            <div className="prism-review-actions">
              <Button
                size="sm"
                variant="primary"
                icon={<GitMerge size={14} />}
                loading={busy === "merge"}
                disabled={!!preview.blocked || (preview.requiresConfirmUnrelated && !same)}
                onClick={runMerge}
              >
                Merge
              </Button>
              <Button size="sm" variant="ghost" onClick={() => setPreview(null)}>
                Cancel
              </Button>
            </div>
          </div>
        )}
        {result && !result.merge.complete && (
          <p role="alert" className="prism-review-warning">
            The merge did not finish: {result.merge.notesWritten} of {result.merge.notesToWrite} notes written, {result.merge.conflicts} changed meanwhile, {result.merge.errors} failed. Preview again to finish it.
          </p>
        )}
      </div>
    </div>
  );
}

// ── not the same person ──────────────────────────────────────────────────────

function NotSame({ api, data, onChanged, onError }: { api: PeopleReviewApi; data: { pairs: NotDuplicate[]; people: PeopleRefs } | null; onChanged: () => void; onError: (e: unknown) => void }) {
  const [busy, setBusy] = useState<string | null>(null);
  if (!data) return <LoadingRows label="Loading…" rows={5} className="p-6" />;
  if (!data.pairs.length) return <p className="prism-review-empty">You have not ruled out any pair yet.</p>;
  return (
    <ul className="prism-review-list" aria-label="Pairs marked not the same person">
      {data.pairs.map((p) => {
        const k = p.personIds.join("\u0000");
        return (
          <li key={k} className="prism-review-row">
            <span className="min-w-0">
              {nameOf(data.people, p.personIds[0])} <span aria-hidden="true">·</span><span className="sr-only">and</span> {nameOf(data.people, p.personIds[1])}
              <span className="prism-review-meta"> · {formatDate(new Date(p.createdAt), { year: "numeric", month: "short", day: "numeric" })}</span>
            </span>
            <Button
              size="sm"
              variant="ghost"
              icon={<Undo2 size={14} />}
              loading={busy === k}
              onClick={async () => {
                setBusy(k);
                try {
                  await api.unmarkNotDuplicate(p.personIds);
                  onChanged();
                } catch (e) {
                  onError(e);
                } finally {
                  setBusy(null);
                }
              }}
            >
              Undo
            </Button>
          </li>
        );
      })}
    </ul>
  );
}

// ── review queue ─────────────────────────────────────────────────────────────

const RELATIONSHIP: Record<string, string> = {
  "email-from": "sent an email",
  "email-to": "received an email",
  "email-cc": "was copied on an email",
  "messages-with": "chats with you",
  "attended-by": "attended a meeting",
  "assigned-to": "is assigned a task",
};
const KEY_KIND: Record<string, string> = { email: "email", matrix: "Matrix id", telegram: "Telegram id", phone: "phone", handle: "handle", name: "name" };

function Queue({ api, page, setPage, onChanged, onError }: { api: PeopleReviewApi; page: CandidatesPage | null; setPage: (p: CandidatesPage) => void; onChanged: () => void; onError: (e: unknown) => void }) {
  const [more, setMore] = useState(false);
  if (!page) return <LoadingRows label="Loading the review queue…" rows={5} icons className="p-6" />;
  if (!page.candidates.length) return <p className="prism-review-empty">The review queue is empty.</p>;
  return (
    <>
      <ul className="prism-review-list" aria-label="Review queue">
        {page.candidates.map((c) => (
          <QueueRow key={c.id} api={api} cand={c} refs={page.people} onDone={onChanged} onError={onError} />
        ))}
      </ul>
      {page.next && (
        <Button
          size="sm"
          loading={more}
          onClick={async () => {
            setMore(true);
            try {
              const next = await api.candidates(page.next);
              setPage({ ...next, candidates: [...page.candidates, ...next.candidates], people: { ...page.people, ...next.people } });
            } catch (e) {
              onError(e);
            } finally {
              setMore(false);
            }
          }}
        >
          Load more
        </Button>
      )}
    </>
  );
}

function QueueRow({ api, cand, refs, onDone, onError }: { api: PeopleReviewApi; cand: ReviewCandidate; refs: PeopleRefs; onDone: () => void; onError: (e: unknown) => void }) {
  const client = useVaultClient();
  const openTab = useUIStore((s) => s.openTab);
  const [person, setPerson] = useState<string>(cand.candidateIds.length === 1 ? cand.candidateIds[0]! : "");
  const [others, setOthers] = useState<PersonSummary[]>([]);
  const [query, setQuery] = useState("");
  const [addIdentity, setAddIdentity] = useState(false);
  const [applyToKey, setApplyToKey] = useState(false);
  const [busy, setBusy] = useState<"link" | "dismiss" | null>(null);
  const [note, setNote] = useState("");

  useEffect(() => {
    const q = query.trim();
    if (q.length < 2 || !client.listPeople) return setOthers([]);
    let live = true;
    const t = setTimeout(() => {
      client.listPeople!(q).then((p) => live && setOthers(p.people.slice(0, 8)), () => live && setOthers([]));
    }, 200);
    return () => { live = false; clearTimeout(t); };
  }, [client, query]);

  const kind = KEY_KIND[cand.key.kind] ?? cand.key.kind;
  const run = async (what: "link" | "dismiss") => {
    setBusy(what);
    setNote("");
    try {
      if (what === "link") {
        const r = await api.resolveCandidate(cand.id, person, { addIdentity, applyToKey });
        if (r.conflicts || r.errors || r.noStamp) {
          setNote(`Linked ${r.linked}; ${r.conflicts + r.noStamp} changed meanwhile and ${r.errors} failed — they stay in the queue.`);
          return;
        }
      } else {
        await api.dismissCandidate(cand.id, applyToKey);
      }
      onDone();
    } catch (e) {
      onError(e);
    } finally {
      setBusy(null);
    }
  };
  const groupName = `person-${cand.id}`;
  return (
    <li className="prism-review-card" data-testid="queue-item">
      <h2>
        {cand.display ? `${cand.display} · ` : ""}
        <span className="prism-review-key">{cand.key.value}</span>
      </h2>
      <p className="prism-review-meta">
        This {kind} {RELATIONSHIP[cand.relationship] ?? cand.relationship} · {cand.reason.replace(/-/g, " ")}
        {" · "}
        <button type="button" className="prism-review-link focus-ring" onClick={() => openTab(cand.sourceNoteId, cand.display || "Source", "document")}>
          Open source
        </button>
      </p>
      <fieldset className="prism-review-choices">
        <legend>Link to</legend>
        {cand.candidateIds.map((id) => (
          <label key={id} className="prism-review-check">
            <input type="radio" name={groupName} checked={person === id} onChange={() => setPerson(id)} />
            <span>{nameOf(refs, id)}</span>
            {refs[id]?.path && <span className="prism-review-meta">{refs[id]!.path}</span>}
          </label>
        ))}
        {others
          .filter((o) => !cand.candidateIds.includes(o.id))
          .map((o) => (
            <label key={o.id} className="prism-review-check">
              <input type="radio" name={groupName} checked={person === o.id} onChange={() => setPerson(o.id)} />
              <span>{o.name}</span>
              {o.path && <span className="prism-review-meta">{o.path}</span>}
            </label>
          ))}
        {client.listPeople && (
          <input className="prism-review-search" type="search" value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Someone else…" aria-label={`Find another person for ${cand.key.value}`} />
        )}
      </fieldset>
      <label className="prism-review-check">
        <input type="checkbox" checked={addIdentity} onChange={(e) => setAddIdentity(e.target.checked)} />
        <span>Also save this {kind} on the person</span>
      </label>
      <label className="prism-review-check">
        <input type="checkbox" checked={applyToKey} onChange={(e) => setApplyToKey(e.target.checked)} />
        <span>Apply to all rows with this {kind}</span>
      </label>
      {note && <p role="status" className="prism-review-warning">{note}</p>}
      <div className="prism-review-actions">
        <Button size="sm" variant="primary" disabled={!person} loading={busy === "link"} onClick={() => run("link")}>
          Link
        </Button>
        <Button size="sm" variant="ghost" loading={busy === "dismiss"} onClick={() => run("dismiss")}>
          Dismiss
        </Button>
      </div>
    </li>
  );
}

import React from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { VaultClientProvider, useAgentChatStore } from "@prism/core";
import { createHttpHostServices, type LabelRow, type LabelSet, type LabelView } from "../../../packages/core/src/lib/host/services";
import { LabelReview } from "../../../packages/core/src/components/layout/LabelReview";

// An invented vault: no name, address or title here is real.
const SCOPE: LabelSet = { id: "scope", name: "Work or personal", prefix: "scope", labels: [{ tag: "scope-work", name: "Work" }, { tag: "scope-personal", name: "Personal" }] };
const params = new URLSearchParams(location.search);
if (params.has("dark")) document.documentElement.className = "dark";
const W = "scope-work", P = "scope-personal";
const row = (id: string, title: string, over: Partial<LabelRow> = {}): LabelRow => ({ id, path: `vault/messages/email/${id}`, title, from: "Ada Example <ada@buoy.example>", labels: [P], by: "fail-safe", confidence: 0.95, at: `2026-01-02T00:00:${id.slice(-2).padStart(2, "0")}Z`, review: true, ...over });
const rows: LabelRow[] = [
  row("both", "Water board: minutes and a birthday", { labels: [W, P], confidence: null, by: null }),
  row("long", "Re: Fwd: A very long subject line about the watershed funding round that goes on past the edge of any phone screen", { from: "a.very.long.address.that.never.wraps.by.itself@an-equally-long-domain-name.example" }),
  ...Array.from({ length: 70 }, (_, i) => row(`n${i + 10}`, `Budget question ${i + 1}`, { confidence: 0.9 - i / 200 })),
  row("rule", "Clinic appointment", { by: "rule", confidence: 1, review: false }),
  row("sure", "Weekly planning call", { by: "model+rule", confidence: 0.93, labels: [W], review: false, from: null, path: "vault/meetings/sure" }),
  row("new", "Arrived this morning", { labels: [], by: null, confidence: null, at: null, review: false }),
];
const before = new Map<string, LabelRow>();
const inView: Record<LabelView, (r: LabelRow) => boolean> = { check: (r) => r.labels.length > 1 || r.review, recent: (r) => r.labels.length > 0 && r.by !== "person", person: (r) => r.by === "person", none: (r) => !r.labels.length };
const control = { sets: params.has("empty") ? [] as LabelSet[] : [SCOPE], fail: "", skip: {} as Record<string, string>, calls: [] as Array<{ method: string; path: string; body: any }> };
const host = createHttpHostServices({
  scope: () => "a",
  fetch: async (path, init) => {
    const method = init?.method ?? "GET";
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    control.calls.push({ method, path, body });
    if (params.has("deny")) return Response.json({ error: "forbidden" }, { status: 403 });
    if (params.has("old")) return Response.json({ error: "not_found" }, { status: 404 });
    if (control.fail) { const detail = control.fail; control.fail = ""; return Response.json({ error: "vault_unreachable", detail }, { status: 502 }); }
    if (path.endsWith("/cleanup/tags")) return Response.json({ tags: [["scope-personal", 15185], ["scope-work", 4485], ["mood/calm", 12], ["mood/loud", 9]].map(([tag, count]) => ({ tag, count })) });
    if (path.endsWith("/status")) return Response.json({ atOnce: 50, sets: control.sets, suggestions: control.sets.some((s) => s.id === "scope") ? [] : [SCOPE] });
    if (path.endsWith("/list")) {
      const all = rows.filter(inView[body.view as LabelView]);
      const found = all.filter((r) => (!body.label || r.labels.includes(body.label)) && `${r.title} ${r.from} ${r.path}`.toLowerCase().includes(body.q.toLowerCase()));
      const folder = (r: LabelRow) => r.path.split("/").slice(0, 2).join("/");
      const hits = found.filter((r) => body.folder === null || folder(r) === body.folder).sort((a, b) => (body.sort === "unsure" ? (a.confidence ?? 2) - (b.confidence ?? 2) : (b.confidence ?? 2) - (a.confidence ?? 2)));
      const folders = [...new Set(found.map(folder))].map((f) => ({ folder: f, count: found.filter((r) => folder(r) === f).length }));
      const counts = Object.fromEntries(Object.entries(inView).map(([v, is]) => [v, rows.filter(is).length]));
      return Response.json(structuredClone({ counts, count: hits.length, offset: body.offset, more: hits.length > 50, folders, items: hits.slice(0, 50) }));
    }
    const out = { rows: [] as LabelRow[], skipped: [] as Array<{ id: string; why: string }> };
    if (path.endsWith("/decide")) for (const { id } of body.items) {
      const r = rows.find((x) => x.id === id)!;
      if (control.skip[id] || (body.items.length > 1 && r.by === "rule" && body.label && !r.labels.includes(body.label))) { out.skipped.push({ id, why: control.skip[id] ?? "rule" }); continue; }
      before.set(id, structuredClone(r));
      Object.assign(r, { labels: [body.label ?? r.labels[0]], by: "person", confidence: 1, review: false });
      out.rows.push(r);
    }
    if (path.endsWith("/undo")) for (const id of body.ids) { Object.assign(rows.find((x) => x.id === id)!, before.get(id)); out.rows.push(rows.find((x) => x.id === id)!); }
    if (path.endsWith("/decide") || path.endsWith("/undo")) return Response.json(structuredClone(out));
    if (method === "DELETE") { control.sets = control.sets.filter((s) => !path.endsWith(s.id)); return Response.json({}); }
    const set = { ...body, id: method === "PUT" ? path.split("/").pop() : body.id ?? "made" };
    control.sets = [...control.sets.filter((s) => s.id !== set.id), set];
    return Response.json({ id: set.id }, { status: 201 });
  },
});
const vault = { getNote: async (id: string) => ({ id, content: id === "both" ? "" : `<p>Hello, the <b>budget</b> for ${id} is attached.</p><script>window.pwned = 1</script>` }) };
useAgentChatStore.setState({ scope: "a" });
Object.assign(window, { prismLabelFixture: control });
const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
createRoot(document.getElementById("root")!).render(<React.StrictMode><QueryClientProvider client={client}><VaultClientProvider client={vault as never}><main style={{ padding: 16, maxWidth: 640, color: "var(--text-primary)" }}><h3>Label review</h3><LabelReview host={host} /></main></VaultClientProvider></QueryClientProvider></React.StrictMode>);

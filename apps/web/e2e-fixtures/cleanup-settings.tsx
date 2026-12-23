import React from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { useAgentChatStore } from "@prism/core";
import { createHttpHostServices, type CleanupRuleDef, type CleanupRuleStatus, type CleanupRun, type CleanupStatus } from "../../../packages/core/src/lib/host/services";
import { CleanupSettings } from "../../../packages/core/src/components/layout/CleanupSettings";

const def = (name: string, tags: string[], days: number, over: Partial<CleanupRuleDef> = {}): CleanupRuleDef => ({ name, tags, match: "any", folder: null, days, okTags: [], keepLinked: true, keepProject: true, ...over });
const rule = (id: string, d: CleanupRuleDef, over: Partial<CleanupRuleStatus> = {}): CleanupRuleStatus => ({ ...d, id, enabled: false, started: false, inTrash: 0, lastRun: null, ...over });
const MAIL = "vault/messages/email/";
const status: CleanupStatus = {
  trashDays: 30, maxPerNight: 500, maxDays: 3650, running: null,
  rules: [rule("email-low", def("Low-importance email", ["low"], 30, { folder: MAIL, okTags: ["email", "triaged"] }), { enabled: true, started: true })],
  suggestions: [{ ...def("Informational email", ["informational"], 90, { folder: MAIL, okTags: ["email"] }), id: "email-informational" }],
};
const TAGS = [["email", 8468], ["meeting", 2319], ["low", 3412], ["alert", 640], ["agent-sense", 512], ["tweet-draft", 96], ["a-very-long-tag-name-that-does-not-fit-on-one-line-of-a-small-phone-screen-at-all", 1]].map(([tag, count]) => ({ tag, count }));
const TOTAL = 240;
const items = Array.from({ length: TOTAL }, (_, i) => ({ id: `n${i}`, path: `Notes/n${i}`, title: i === 0 ? "A very long title that goes on and on past the edge of any phone screen you can find" : `Old note ${i}`, at: new Date(Date.UTC(2026, 0, 1 + i)).toISOString() }));
const control = { status, deny: location.search === "?deny", busy: false, noTags: location.search === "?no-tags", calls: [] as Array<{ method: string; path: string; body: any }>, finish() {
  const r = status.running!; status.running = null;
  const s = status.rules.find((x) => x.id === r.rule)!; s.inTrash = TOTAL; s.lastRun = { ...r, state: "done", done: TOTAL, finishedAt: Date.now() };
} };
const host = createHttpHostServices({
  scope: () => useAgentChatStore.getState().scope ?? "",
  fetch: async (path, init) => {
    const url = new URL(path, "http://x");
    const method = init?.method ?? "GET";
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    control.calls.push({ method, path, body });
    if (control.deny) return Response.json({ error: "forbidden" }, { status: 403 });
    const r = status.rules.find((x) => url.pathname.includes(`/rules/${x.id}`));
    const page = (o: number) => ({ count: TOTAL, offset: o, items: items.slice(o, o + 100), more: o + 100 < TOTAL });
    if (url.pathname.endsWith("/tags")) return control.noTags ? Response.json({ error: "vault_unreachable", detail: "The vault did not answer. Try again." }, { status: 502 }) : Response.json({ tags: TAGS });
    if (url.pathname.endsWith("/preview")) return Response.json({ ...page(body.offset), kept: { linked: 54, tags: 3 }, otherTags: body.okTags.includes("social") ? {} : { social: 3 } });
    if (url.pathname.endsWith("/trash")) return Response.json(page(Number(url.searchParams.get("offset"))));
    if (url.pathname.endsWith("/run")) {
      if (control.busy) return Response.json({ error: "cleanup_busy", detail: "Another clean-up is running." }, { status: 409 });
      r!.started = true;
      status.running = { id: "run", rule: r!.id, kind: "manual", state: "running", total: TOTAL, done: 60, failed: 0, startedAt: Date.now(), finishedAt: null, error: null } satisfies CleanupRun;
    } else if (url.pathname.endsWith("/stop")) control.finish();
    else if (url.pathname.endsWith("/restore")) status.rules.find((x) => x.inTrash)!.inTrash = body.noteId ? TOTAL - 1 : 0;
    else if (method === "DELETE") status.rules = status.rules.filter((x) => x !== r);
    else if (method === "PUT") Object.assign(r!, body, body.enabled ? {} : { started: false });
    else if (method === "POST") {
      const { id = `rule-${status.rules.length}`, enabled, ...d } = body;
      status.rules.push(rule(id, { ...d, name: d.name || d.tags.join(", ") }, { enabled }));
      status.suggestions = status.suggestions.filter((s) => s.id !== id);
      return Response.json({ id, status: structuredClone(status) }, { status: 201 });
    }
    return Response.json(structuredClone(status));
  },
});
useAgentChatStore.setState({ scope: "a" });
Object.assign(window, { prismCleanupFixture: control });
const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
createRoot(document.getElementById("root")!).render(<React.StrictMode><QueryClientProvider client={client}><main style={{ padding: 16, maxWidth: 640 }}><h3>Clean-up</h3><CleanupSettings host={host} /></main></QueryClientProvider></React.StrictMode>);

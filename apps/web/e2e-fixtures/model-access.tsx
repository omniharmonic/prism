import React from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { VaultClientProvider, useAgentChatStore } from "@prism/core";
import { createHttpHostServices, type ModelAccessPolicy, type ModelAccessReport } from "../../../packages/core/src/lib/host/services";
import { ModelAccessSettings } from "../../../packages/core/src/components/layout/ModelAccessSettings";

// Invented AIs and tags: the screen knows none by itself.
const params = new URLSearchParams(location.search);
if (params.has("dark")) document.documentElement.className = "dark";
const SMALL = { provider: "homebox", model: "maker/small-1" }, BIG = { provider: "cloudco", model: "big-9" }, BIGGER = { provider: "cloudco", model: "big-10" };
const saved: ModelAccessPolicy = { watching: true, rules: [{ provider: "homebox", model: "*", access: "all" }, { provider: "cloudco", model: "*", access: { only: ["studio"] } }], other: { only: [] }, privateChats: { about: null, keepOn: null } };
const none = { notesUnknown: 0, turnsHeld: 0, turnsUnsorted: 0, chats: 0, chatsHeld: 0, tools: [] };
const report: ModelAccessReport = {
  days: 7, since: "2026-01-01T00:00:00Z",
  models: [
    { ...none, ...SMALL, access: "all", turns: 41, notes: 120, notesHeld: 0 },
    { ...BIG, access: { only: ["studio"] }, turns: 12, notes: 30, notesHeld: 4, notesUnknown: 1, turnsHeld: 1, turnsUnsorted: 2, chats: 3, chatsHeld: 1, tools: [{ name: "a_tool_with_a_very_long_name_that_never_wraps_by_itself_anywhere", count: 5 }, { name: "read_file", count: 2 }] },
  ],
  leftOut: { answers: 9, offered: 2, taken: 0, chats: [{ id: "c3", title: "Planting plans for the week with a title that is far too long for a phone to show on one line", at: "2026-01-02T00:00:00Z" }, { id: "c4", title: null, at: "2026-01-02T00:00:00Z" }] },
  examples: [
    { ...BIG, kind: "note", id: "n1", title: "Planting list for a very long spring that goes on past the edge of any phone screen", tags: ["garden", "a", "b", "c", "d"], private: false, unsorted: false, at: "2026-01-02T00:00:00Z" },
    { ...BIG, kind: "chat", id: "c1", title: null, tags: [], private: false, unsorted: true, at: "2026-01-02T00:00:00Z" },
    { ...BIG, kind: "chat", id: "c2", title: "Evening plans", tags: [], private: true, unsorted: false, at: "2026-01-02T00:00:00Z" },
  ],
};
const control = { policy: params.has("new") ? null as ModelAccessPolicy | null : saved, fail: "", calls: [] as Array<{ method: string; path: string; body: unknown }> };
const host = createHttpHostServices({
  scope: () => "a",
  fetch: async (path, init) => {
    const method = init?.method ?? "GET";
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    control.calls.push({ method, path, body });
    if (path.endsWith("/cleanup/tags")) return Response.json({ tags: [["garden", 310], ["studio", 120], ["attic", 44], ["recipes", 12]].map(([tag, count]) => ({ tag, count })) });
    if (params.has("deny")) return Response.json({ error: "forbidden" }, { status: 403 });
    if (params.has("off")) return Response.json({ error: "not_found" }, { status: 404 });
    if (params.has("old")) return Response.json({ policy: null, sets: [], models: [], auto: true, keepDays: 30 });
    if (path.endsWith("/report")) return Response.json(control.policy ? report : { ...report, models: [], examples: [], leftOut: undefined });
    if (method === "PUT") {
      if (control.fail) { const detail = control.fail; control.fail = ""; return Response.json({ error: "bad_request", detail }, { status: 400 }); }
      control.policy = body as ModelAccessPolicy;
      return Response.json({ policy: body });
    }
    return Response.json({
      policy: control.policy, keepDays: 30, auto: params.has("noauto") ? null : { about: "health, money or finances", keepOn: SMALL, choices: [SMALL, BIG] },
      ais: [{ provider: "homebox", name: "Home box", models: [SMALL.model] }, { provider: "cloudco", name: "Cloud Co", models: [BIG.model, BIGGER.model] }, ...(params.has("later") ? [{ provider: "newco", name: "New Co", models: ["fresh-1"] }] : [])],
    });
  },
});
useAgentChatStore.setState({ scope: "a" });
Object.assign(window, { prismAccessFixture: control });
const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
createRoot(document.getElementById("root")!).render(<React.StrictMode><QueryClientProvider client={client}><VaultClientProvider client={{} as never}><main style={{ padding: 16, maxWidth: 640, color: "var(--text-primary)" }}><h3>Model access</h3><ModelAccessSettings host={host} /></main></VaultClientProvider></QueryClientProvider></React.StrictMode>);

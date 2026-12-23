import { Component, useEffect, useMemo, useState, type ErrorInfo, type ReactNode } from "react";
import { reportClientError } from "./lib/diagnostics/clientErrors";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { InvalidationSubscriber } from "./data/InvalidationContext";
import { Shell } from "./components/layout/Shell";
import { Onboarding } from "./components/layout/Onboarding";
import { useAgentChatStore } from "./lib/agent/chatStore";
import { useUIStore } from "./app/stores/ui";
import { focusHeading, parseHeadingHash } from "./lib/pages/headingLinks";



export class ErrorBoundary extends Component<{ children: ReactNode }, { error: Error | null }> {
  state = { error: null as Error | null };

  static getDerivedStateFromError(error: Error) {
    return { error };
  }

  // L-1: what the boundary catches is recorded (on the device, and the owner's own server).
  componentDidCatch(error: Error, info: ErrorInfo) {
    reportClientError("boundary", error, info.componentStack?.trim().split("\n")[0]?.trim());
  }

  render() {
    if (this.state.error) {
      return (
        <div role="alert" style={{ padding: 40, background: "var(--bg-base, #191a1e)", color: "var(--text-primary, #fff)", minHeight: "100dvh", fontFamily: "Inter, system-ui, sans-serif", boxSizing: "border-box" }}>
          <h2 style={{ fontSize: 22, margin: "0 0 8px" }}>Something went wrong</h2>
          <p style={{ margin: "0 0 16px", color: "var(--text-secondary, #aaa)" }}>Reload to continue. Your saved work is safe, and edits to live pages are kept on this device until they sync.</p>
          <button type="button" onClick={() => window.location.reload()} style={{ minHeight: 44, padding: "10px 18px", borderRadius: "var(--radius-md)", border: "1px solid currentColor", background: "transparent", color: "inherit", font: "inherit", cursor: "pointer" }}>
            Reload Prism
          </button>
          <details style={{ marginTop: 20, color: "var(--text-secondary, #aaa)" }}>
            <summary style={{ cursor: "pointer" }}>Details</summary>
            <pre style={{ fontSize: "var(--text-sm)", marginTop: 12, whiteSpace: "pre-wrap" }}>{this.state.error.message}</pre>
            <pre style={{ fontSize: "var(--text-xs)", marginTop: 8, whiteSpace: "pre-wrap", opacity: 0.8 }}>{this.state.error.stack}</pre>
          </details>
        </div>
      );
    }
    return this.props.children;
  }
}

export interface InitialTab {
  id: string;
  title: string;
  type: string;
}

/** Shown for the moment between a vault switch and the server's answer. Quiet at first: a fast
 *  answer never flashes text (it is announced to assistive tech either way). */
function AudiencePending() {
  const [slow, setSlow] = useState(false);
  useEffect(() => { const timer = setTimeout(() => setSlow(true), 300); return () => clearTimeout(timer); }, []);
  return (
    <div role="status" aria-live="polite" style={{ height: "100dvh", display: "grid", placeItems: "center", background: "var(--bg-base)", color: "var(--text-secondary)", fontSize: "var(--text-base)" }}>
      <span style={{ opacity: slow ? 1 : 0, transition: "opacity var(--motion-base, 150ms) ease" }}>Switching vault…</span>
    </div>
  );
}

function App({ skipOnboarding, initialTab }: { skipOnboarding?: boolean; initialTab?: InitialTab } = {}) {
  // Show onboarding for first-time users, skip for returning users.
  // `skipOnboarding` lets a shell force-skip the (Tauri-only) wizard — the web
  // shell passes it for capability-link viewers and invited non-owners, who must
  // never see the desktop owner setup flow. Desktop passes nothing → unchanged.
  const audience = useAgentChatStore(state => state.scope);
  // A vault switch drops the audience until the host has asked the server who we are there
  // (one round trip). The workspace is NOT mounted in between: mounted for "nobody yet", it was
  // thrown away again at the confirmation — with the drawer, menu or search text the person had
  // opened in it meanwhile — and it fetched the new vault's tree twice.
  const switching = useAgentChatStore(state => state.audiencePending) && audience === null;
  // A newly confirmed account/vault must not inherit in-memory query results.
  // The keyed provider recreates observers as well as their cache; persistent
  // drafts remain in the separately scoped host stores.
  // Offline (wave 2E, NP-OF-01/03/04): TanStack's default `networkMode: "online"`
  // PAUSES queries and mutations while the browser is offline, so cached pages
  // never reached the host's offline read cache and an offline save sat in
  // memory (lost on reload) instead of the durable outbox. Queries run once
  // (the transport serves its cache), mutations always reach the transport.
  const queryClient = useMemo(() => new QueryClient({ defaultOptions: { queries: { staleTime: 5_000, retry: 1, networkMode: "offlineFirst" }, mutations: { networkMode: "always" } } }), [audience]);
  const [onboarded, setOnboarded] = useState(() => {
    try {
      return localStorage.getItem("prism:onboarded") === "true";
    } catch {
      return false;
    }
  });

  const handleOnboardingComplete = () => {
    try {
      localStorage.setItem("prism:onboarded", "true");
    } catch { /* ignore */ }
    setOnboarded(true);
  };

  // Soft vault switch: the web shell repoints the active vault and fires
  // `prism:vault-changed` instead of a full page reload (a reload would activate
  // a waiting service-worker version mid-session — "switching changed the app").
  // Drop all cached server state + close tabs (their note ids belong to the old
  // vault) so every view refetches against the newly-selected vault.
  useEffect(() => {
    const onVaultChanged = () => {
      queryClient.clear();
      useUIStore.getState().closeAllTabs();
    };
    window.addEventListener("prism:vault-changed", onVaultChanged);
    return () => window.removeEventListener("prism:vault-changed", onVaultChanged);
  }, [queryClient]);

  // Deep-link support: a shell can boot straight into a surface (e.g. the Map
  // tab from a /bioregion or /map URL) instead of an empty canvas. One-shot.
  useEffect(() => {
    if (!initialTab) return;
    useUIStore.getState().openTab(initialTab.id, initialTab.title, initialTab.type as never);
    // `/page/<id>#h-<slug>` ("Copy link to heading"): land on that heading once the page is up.
    const heading = initialTab.type === "document" && typeof location !== "undefined" ? parseHeadingHash(location.hash) : null;
    if (heading) void focusHeading(heading, initialTab.id, 20_000);
  }, [initialTab]);

  return (
    <ErrorBoundary>
      <QueryClientProvider key={audience ?? "unconfirmed"} client={queryClient}>
        <InvalidationSubscriber />
        {switching ? <AudiencePending /> : (onboarded || skipOnboarding) ? <Shell /> : <Onboarding onComplete={handleOnboardingComplete} />}
      </QueryClientProvider>
    </ErrorBoundary>
  );
}

export default App;

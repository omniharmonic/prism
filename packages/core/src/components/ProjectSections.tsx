import { LoadingRows } from "./ui/Skeleton";
import { useInfiniteQuery } from "@tanstack/react-query";
import { Button } from "./ui/Button";
import { useVaultClient } from "../data/VaultClientContext";
import { PROJECT_SECTIONS, type ProjectNote, type ProjectSection } from "../lib/projects/related";

export function ProjectSections({ project, onNavigate }: { project: ProjectNote; onNavigate?: (target: string) => void }) {
  const client = useVaultClient();
  return <aside aria-label="Project activity" style={{ maxWidth: "var(--content-measure)", margin: "32px auto", fontFamily: "var(--font-sans)" }}>
    {PROJECT_SECTIONS.map(kind => <Section key={kind} project={project} kind={kind} onNavigate={onNavigate} client={client} />)}
  </aside>;
}
function Section({ project, kind, onNavigate, client }: { project: ProjectNote; kind: ProjectSection; onNavigate?: (target: string) => void; client: ReturnType<typeof useVaultClient> }) {
  const query = useInfiniteQuery({
    queryKey: ["vault", "project-related", client.scope?.() ?? "", project.id, kind],
    initialPageParam: "",
    queryFn: ({ pageParam }) => {
      if (!client.getProjectRelated) throw new Error("Project sections unavailable");
      return client.getProjectRelated(project.id, kind, pageParam);
    },
    getNextPageParam: page => page.next ?? undefined,
    staleTime: 10_000,
  });
  const items = query.data?.pages.flatMap(page => page.items) ?? [];
  return <section aria-label={kind} style={{ borderTop: "1px solid var(--border-subtle)", padding: "16px 0" }}>
    <h2 style={{ fontSize: 16, fontWeight: 600, margin: "0 0 8px", textTransform: "capitalize" }}>{kind} {query.data && <span style={{ color: "var(--text-secondary)", fontWeight: 400 }}>({query.data.pages[0]!.total})</span>}</h2>
    {query.isPending ? <LoadingRows label={`Loading ${kind}…`} rows={2} /> : query.isError ? <div role="alert" className="project-section-empty"><p>Couldn’t load {kind}.</p><Button size="sm" onClick={() => void query.refetch()}>Try again</Button></div> : !items.length ? <p className="project-section-empty">No {kind} linked to this project yet.</p> : <ul className="project-section-list">{items.map(item => <li key={item.id}><button onClick={() => onNavigate?.(item.path ?? item.id)} className="project-section-row interactive focus-ring"><span className="project-section-title">{item.title}</span>{item.date && <span className="project-section-meta">{item.date.slice(0, 10)}</span>}{item.status && <span className="project-section-meta">{item.status}</span>}</button></li>)}</ul>}
    {query.hasNextPage && <Button size="sm" variant="ghost" loading={query.isFetchingNextPage} onClick={() => void query.fetchNextPage()}>{query.isFetchingNextPage ? "Loading…" : "Show more"}</Button>}
  </section>;
}

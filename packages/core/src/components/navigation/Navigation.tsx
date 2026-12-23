import { NavigationPreferences, useNavigationPreferences, TOOL_NAMES, type NavigationTool } from "./NavigationPreferences";
import { useNoteShortcuts } from "./NoteShortcuts";
import { useCallback, useEffect, useRef, useState } from "react";
import { Search, Calendar, MessageSquare, PenSquare, Bot, RefreshCw, ChevronRight, FileText, Star, X, MapPin, FolderPlus, ChevronsDownUp, Sparkles, Users, Plus, Settings2, LayoutTemplate, ChevronDown } from "lucide-react";
import { useQueryClient } from "@tanstack/react-query";
import { useIsMobile } from "../../app/hooks/useIsMobile";
import { usePullToRefresh } from "../../lib/gestures/usePullToRefresh";
import { PrismMark } from "../brand/PrismMark";
import { Input } from "../ui/Input";
import { ProjectTree } from "./ProjectTree";
import { SearchPanel } from "./SearchPanel";
import { NewContentMenu } from "./NewContentMenu";
import { VaultSwitcher } from "./VaultSwitcher";
import { useDebounce } from "use-debounce";
import { useSettingsStore } from "../../app/stores/settings";
import { useUIStore } from "../../app/stores/ui";
import { useCreateNote } from "../../app/hooks/useParachute";
import { ComposeMessage } from "../comms/ComposeMessage";
import type { ContentType } from "../../lib/types";
import { useAgentAvailable } from "../../data/AgentClientContext";
import { openAgentChat } from "../../lib/agent/chatStore";
import { usePagesUI } from "../../lib/pages/store";
import { PageIcon } from "../../lib/pages/icons";
import { Home as HomeIcon, Inbox as InboxIcon } from "lucide-react";
import { InboxBadge, openInbox } from "../inbox/InboxNavButton";
import { SyncStateBadge } from "../layout/SyncStateBadge";
import { TrashDropTarget } from "./TrashDropTarget";
import { AccountMenu } from "./AccountMenu";
import { useQuickCreatePage } from "../../lib/pages/quickCreate";
import { useUnreadCount } from "../../lib/notifications/hooks";
import { SharedWithMe, useViewerIsGuest } from "../sharing/SharedWithMe";

export function Navigation() {
  const preferences = useNavigationPreferences();
  const [preferencesOpen, setPreferencesOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState("");
  const [debouncedQuery] = useDebounce(searchQuery, 200);
  const [showNewMenu, setShowNewMenu] = useState(false);
  const openNewMenu = useCallback(() => setShowNewMenu(true), []);
  const quickCreate = useQuickCreatePage(openNewMenu);
  const [showCompose, setShowCompose] = useState(false);
  const [newFolderOpen, setNewFolderOpen] = useState(false);
  const [newFolderName, setNewFolderName] = useState("");
  const createNote = useCreateNote();
  const folderPending = useRef(false);
  const [folderError, setFolderError] = useState("");
  const collapseNav = useUIStore((s) => s.collapseNav);
  // A phone has no ⌘K: the search field's hint is for keyboards only.
  const isPhone = useIsMobile();
  // Phone: pull the sidebar / Browse drawer down to refetch the tree and the open vault
  // queries — what the "Refresh vault" button beside Pages does.
  const pullClient = useQueryClient();
  const pull = usePullToRefresh<HTMLDivElement>({ label: "Pages", onRefresh: () => pullClient.refetchQueries({ queryKey: ["vault"], type: "active" }) });
  const sidebarLabel = useSettingsStore((s) => s.sidebarLabel);
  const shortcuts = useNoteShortcuts();
  const { favorites, recents, toggleFavorite } = shortcuts;
  // NP-SB-04: favorites reorder by drag, or Alt+Shift+↑/↓ on a focused row (the tab strip's keys).
  const [favDrag, setFavDrag] = useState<{ id: string; over: string | null } | null>(null);
  const [favNotice, setFavNotice] = useState("");
  const moveFavorite = (id: string, index: number) => {
    const to = Math.max(0, Math.min(favorites.length - 1, index));
    const item = favorites.find((f) => f.id === id);
    if (!item || !shortcuts.moveFavorite || favorites[to]?.id === id) return;
    shortcuts.moveFavorite(id, to);
    setFavNotice(`${item.title} moved to position ${to + 1} of ${favorites.length} in Favorites`);
  };
  // Section open state: synced per user × vault when the server keeps preferences.
  const sectionProps = (id: string, defaultOpen: boolean) => shortcuts.synced && shortcuts.collapsed
    ? { open: !shortcuts.collapsed.includes(id), onToggle: (open: boolean) => shortcuts.setCollapsed(id, !open) }
    : { defaultOpen };
  // "Show in the sidebar" (a breadcrumb's folder): the Pages section opens for the row.
  const revealSeq = usePagesUI((s) => s.revealTarget?.seq ?? 0);
  const openTab = useUIStore((s) => s.openTab);
  const activeTabId = useUIStore((s) => s.activeTabId);
  const openTabs = useUIStore((s) => s.openTabs);
  // Server agent sessions (WP3.2): owner-only, and only on shells with an AgentClient.
  const agentChat = useAgentAvailable();
  // Notifications inbox (wave 2A): shown only when this server has the feature.
  const inbox = useUnreadCount();
  // NP-SB-09: a guest (no workspace role) sees what was shared with them and none
  // of the workspace's own sections.
  const guest = useViewerIsGuest();

  const handleOpenMessages = () => {
    openTab("vault-messages", "Messages", "vault-messages" as ContentType);
  };

  const handleOpenCalendar = () => {
    openTab("calendar-dashboard", "Calendar", "calendar-dashboard" as ContentType);
  };

  const handleOpenAgentActivity = () => {
    openTab("agent-activity", "Agent", "agent-activity" as ContentType);
  };

  const handleOpenNetwork = () => {
    openTab("network", "Workspace settings", "network" as ContentType);
  };

  const handleOpenMap = () => {
    openTab("map", "Map", "map" as ContentType);
  };

  // "New folder" for a path-based vault. Parachute has no empty-folder entity —
  // a folder exists only because notes carry that path prefix. So we materialize
  // the folder by seeding a first note (`<folder>/Untitled`) inside it, then open
  // it. (useCreateNote already invalidates the vault query, refreshing the tree.)
  const handleCreateFolder = async () => {
    if (folderPending.current) return;
    const raw = newFolderName.trim();
    setFolderError("");
    if (!raw) return;
    // Sanitize: no leading/trailing slashes, drop "." / ".." traversal segments.
    const folder = raw
      .split("/")
      .map((s) => s.trim())
      .filter((s) => s && s !== "." && s !== "..")
      .join("/");
    if (!folder) return;
    folderPending.current = true;
    try {
      const note = await createNote.mutateAsync({ path: `${folder}/Untitled`, content: "# Untitled" });
      setNewFolderOpen(false);
      setNewFolderName("");
      openTab(note.id, "Untitled", "document");
    } catch (e) {
      setFolderError(e instanceof Error ? e.message : "Could not create the folder. Try again.");
    } finally {
      folderPending.current = false;
    }
  };

  const activeNoteId = openTabs.find(tab => tab.id === activeTabId)?.noteId;
  // Every destination but Home is placed (or hidden) by the person: "Your sidebar". `available: false`
  // = this workspace or account does not have it, whatever the preference says.
  const tools: Record<NavigationTool, { icon: React.ReactNode; onClick: () => void; active: boolean; trailing?: React.ReactNode; ariaLabel?: string; available?: boolean }> = {
    inbox: { icon: <InboxIcon size={16} />, onClick: openInbox, active: activeNoteId === "notifications", available: inbox.available,
      ariaLabel: inbox.count > 0 ? `Inbox, ${inbox.count} unread` : "Inbox", trailing: <span className="flex items-center" style={{ paddingRight: 8 }}><InboxBadge /></span> },
    messages: { icon: <MessageSquare size={16} />, onClick: handleOpenMessages, active: activeNoteId === "vault-messages",
      trailing: <RowAction title="Compose message" onClick={() => setShowCompose(true)} icon={<PenSquare size={14} />} /> },
    agent: { icon: <Sparkles size={16} />, onClick: () => openAgentChat(), active: activeNoteId === "agent-chat", available: !!agentChat },
    calendar: { icon: <Calendar size={16} />, onClick: handleOpenCalendar, active: activeNoteId === "calendar-dashboard" },
    people: { icon: <Users size={16} />, onClick: () => openTab("people", "People", "people" as ContentType), active: activeNoteId === "people" },
    automations: { icon: <Bot size={16} />, onClick: handleOpenAgentActivity, active: activeNoteId === "agent-activity" },
    map: { icon: <MapPin size={16} />, onClick: handleOpenMap, active: activeNoteId === "map" },
  };
  const toolRows = (placement: "pinned" | "tools") => preferences.value.order.filter(id => preferences.value.placement[id] === placement && tools[id].available !== false)
    .map(id => { const { available: _available, ...row } = tools[id]; return <NavItem key={id} label={TOOL_NAMES[id]} {...row} />; });

  return (
    <div
      data-density={preferences.value.density}
      className="workspace-navigation h-full flex flex-col"
      style={{
        background: "var(--bg-sidebar)",
      }}
    >
      {/* Workspace header — brand mark + name (Notion/Anytype space header) */}
      <div
        className="flex items-center gap-2.5 flex-shrink-0"
        style={{ height: 64, padding: "0 14px" }}
      >
        <PrismMark decorative className="flex-shrink-0" />
        <span
          style={{
            fontSize: "var(--text-md)",
            fontWeight: 650,
            letterSpacing: "-0.015em",
            color: "var(--text-primary)",
          }}
        >
          Prism
        </span>
      </div>

      <div className="workspace-vault-heading"><VaultSwitcher onManage={handleOpenNetwork} placement="below" /></div>

      {/* Search */}
      <div style={{ padding: "0 10px 8px" }}>
        <Input
          icon={<Search size={14} />}
          placeholder={isPhone ? "Search…" : "Search… (\u2318K)"}
          value={searchQuery}
          onChange={(e) => setSearchQuery(e.target.value)}
        />
      </div>

      {/* Search results overlay */}
      {debouncedQuery.length > 0 ? (
        <SearchPanel query={debouncedQuery} onClose={() => setSearchQuery("")} />
      ) : (
        <div className="workspace-nav-scroll flex-1 overflow-auto" style={{ padding: "0 8px 20px" }} ref={pull.ref}>
          {pull.indicator}
          {/* Quick-access items */}
          <nav aria-label="Workspace destinations" style={{ display: "flex", flexDirection: "column", gap: 1, paddingBottom: 4 }}>
            <NavItem icon={<HomeIcon size={16} />} label="Home" active={activeNoteId === "home"} onClick={() => openTab("home", "Home", "home" as ContentType)} />
            {/* A guest has the Inbox only; everyone else places every destination themselves. */}
            {guest
              ? inbox.available && <NavItem icon={tools.inbox.icon} label="Inbox" active={tools.inbox.active} onClick={openInbox} ariaLabel={tools.inbox.ariaLabel} trailing={tools.inbox.trailing} />
              : toolRows("pinned")}
          </nav>

          {shortcuts.recoverable && <div className="mx-3 my-3 rounded-lg border border-[var(--border-subtle)] p-3 text-xs text-[var(--text-secondary)]">
            <p>Older shortcuts are available. Recover only notes you can open in this workspace.</p>
            <button className="focus-ring mt-2 min-h-control text-[var(--text-accent)]" disabled={shortcuts.recovering} onClick={shortcuts.recover}>{shortcuts.recovering ? "Checking access…" : "Recover older shortcuts"}</button>
            <button className="focus-ring ml-3 min-h-control" onClick={shortcuts.dismissRecovery}>Dismiss</button>
          </div>}
          {shortcuts.recoveryMessage && <p role="status" className="mx-3 my-2 text-xs text-[var(--text-secondary)]">{shortcuts.recoveryMessage}</p>}
          {shortcuts.unavailable && <div role="status" className="mx-3 my-2 text-xs text-[var(--text-secondary)]">Some shortcuts are unavailable. <button className="focus-ring min-h-control text-[var(--text-accent)]" onClick={shortcuts.retry}>Retry shortcuts</button></div>}
          {shortcuts.storageUnavailable && <p role="status" className="mx-3 my-2 text-xs text-[var(--text-secondary)]">Shortcuts work here, but couldn’t be saved on this device.</p>}
          {/* Favorites — always present, so there is a visible place to pin pages. */}
          <NavSection label="Favorites" {...sectionProps("favorites", true)}>
            {favorites.length === 0 && (
              <p className="workspace-nav-empty" style={{ padding: "2px 10px 6px 28px", fontSize: "var(--text-xs)", color: "var(--text-muted)" }}>
                Star a page to pin it here.
              </p>
            )}
            {favorites.map((f, index) => (
              <NavItem
                key={f.id}
                icon={<PageIcon noteId={f.id} fallback={<Star size={14} fill="var(--color-accent)" color="var(--color-accent)" />} />}
                label={f.title}
                active={openTabs.find((t) => t.id === activeTabId)?.noteId === f.id}
                onClick={() => openTab(f.id, f.title, f.type)}
                trailing={<RowAction title="Remove from Favorites" onClick={() => toggleFavorite(f)} icon={<X size={12} />} />}
                reorder={shortcuts.moveFavorite && favorites.length > 1 ? {
                  dragging: favDrag?.id === f.id,
                  over: favDrag && favDrag.over === f.id && favDrag.id !== f.id ? (favorites.findIndex((x) => x.id === favDrag.id) < index ? "after" : "before") : null,
                  onDragStart: () => setFavDrag({ id: f.id, over: null }),
                  onDragOver: () => setFavDrag((d) => (d && d.over !== f.id ? { ...d, over: f.id } : d)),
                  onDrop: () => { if (favDrag && favDrag.id !== f.id) moveFavorite(favDrag.id, index); setFavDrag(null); },
                  onDragEnd: () => setFavDrag(null),
                  onMove: (delta) => moveFavorite(f.id, index + delta),
                } : undefined}
              />
            ))}
            <span className="sr-only" role="status" aria-live="polite">{favNotice}</span>
          </NavSection>

          {/* Recently opened notes */}
          {recents.length > 0 && (
            <NavSection label="Recent" {...sectionProps("recent", shortcuts.synced)}>
              {recents.map((r) => (
                <NavItem
                  key={r.id}
                  icon={<PageIcon noteId={r.id} fallback={<FileText size={16} />} />}
                  label={r.title}
                  active={openTabs.find((t) => t.id === activeTabId)?.noteId === r.id}
                  onClick={() => openTab(r.id, r.title, r.type)}
                />
              ))}
            </NavSection>
          )}

          <SharedWithMe guest={guest} activeId={activeNoteId} onOpen={(item) => openTab(item.id, item.title, "document")} />

          {/* Projects / vault notes */}
          {!guest && <><NavSection label={sidebarLabel === "Projects" ? "Pages" : sidebarLabel} {...sectionProps("pages", true)} openSignal={revealSeq} action={<div className="flex items-center"><NavActionButton title="New page from template" icon={<LayoutTemplate size={14} />} onClick={() => usePagesUI.getState().openCreate({ template: true })} /><NavActionButton title="New folder" icon={<FolderPlus size={14} />} onClick={() => { setNewFolderName(""); setNewFolderOpen(true); }} /><NavActionButton title="Collapse all" icon={<ChevronsDownUp size={14} />} onClick={collapseNav} /><RefreshNavButton /></div>}>
            <ProjectTree />
          </NavSection>
          <NavSection label="Tools" action={<NavActionButton title="Customize sidebar" icon={<Settings2 size={14} />} onClick={() => setPreferencesOpen(true)} />}>
            {toolRows("tools")}
            <button type="button" className="focus-ring min-h-control w-full rounded-control px-3 text-left text-xs text-[var(--text-muted)] hover:bg-[var(--glass-hover)]" onClick={() => setPreferencesOpen(true)}>Customize sidebar…</button>
          </NavSection></>}
        </div>
      )}

      {/* Primary creation and workspace administration stay within reach. */}
      <div
        className="workspace-nav-footer"
        style={{
          padding: 8,
          position: "relative",
          borderTop: "1px solid var(--glass-border)",
          display: "flex",
          flexDirection: "column",
          gap: 2,
        }}
      >
        {/* New-folder inline input (path-based vault: an empty folder can't
            persist, so confirming seeds an Untitled note inside it). */}
        {newFolderOpen && (
          <form
            onSubmit={(e) => {
              e.preventDefault();
              handleCreateFolder();
            }}
            className="flex min-w-0 items-center gap-1.5"
          >
            <FolderPlus size={14} style={{ color: "var(--text-muted)", flexShrink: 0 }} />
            <input
              autoFocus
              disabled={createNote.isPending}
              value={newFolderName}
              onChange={(e) => setNewFolderName(e.target.value)}

              onKeyDown={(e) => {
                if (e.key === "Escape") {
                  setNewFolderOpen(false);
                  setNewFolderName("");
                }
              }}
              aria-label="Folder name"
              placeholder="Folder name"
              className="flex-1 min-w-0 w-0 h-7 px-2 text-sm rounded-control outline-none"
              style={{
                background: "var(--glass)",
                border: "1px solid var(--color-accent)",
                color: "var(--text-primary)",
              }}
            />
            <button type="submit" className="focus-ring shrink-0 text-xs px-2 py-2" disabled={createNote.isPending || !newFolderName.trim()}>Add</button>
            <button disabled={createNote.isPending} type="button" aria-label="Cancel folder" className="focus-ring shrink-0 p-2" onClick={() => setNewFolderOpen(false)}><X size={14} /></button>
          </form>
        )}

        {newFolderOpen && folderError && <p role="alert" className="text-xs text-[var(--color-danger)]">{folderError}</p>}
        {/* NP-SB-13: one action → an "Untitled" page with its title focused. The
            caret keeps the type/location chooser one click away. */}
        {!guest && <div className="workspace-new-page-row">
          <button type="button" className="workspace-new-page focus-ring" aria-label="New page" aria-busy={quickCreate.pending || undefined}
            onClick={event => { event.currentTarget.focus(); quickCreate.create(); }}>
            <Plus size={18} /><span>New page</span>
          </button>
          <button type="button" className="workspace-new-page-more focus-ring" aria-label="Choose page type" title="Choose page type and location"
            onClick={event => { event.currentTarget.focus(); setShowNewMenu(true); }}>
            <ChevronDown size={16} aria-hidden />
          </button>
        </div>}
        {!guest && <TrashDropTarget />}
        <NavItem icon={<Settings2 size={16} />} label="Workspace settings" active={openTabs.find(t => t.id === activeTabId)?.noteId === "network"} onClick={handleOpenNetwork} />
        {/* NP-SB-15: the one truthful sync state, in the sidebar footer — beside the account while it
            is short ("Synced"), on its own line when it has more to say. */}
        <div className="workspace-footer-status">
          <AccountMenu />
          <SyncStateBadge variant="footer" />
        </div>
        {showNewMenu && <NewContentMenu onClose={() => setShowNewMenu(false)} />}

      </div>

      {preferencesOpen && <NavigationPreferences preferences={preferences} onClose={() => setPreferencesOpen(false)} />}
      {/* Compose message modal */}
      {showCompose && <ComposeMessage onClose={() => setShowCompose(false)} />}
    </div>
  );
}

/** Primary action and trailing actions are sibling buttons for keyboard access. */
interface RowReorder {
  dragging: boolean;
  over: "before" | "after" | null;
  onDragStart: () => void;
  onDragOver: () => void;
  onDrop: () => void;
  onDragEnd: () => void;
  /** Keyboard: -1 = up, +1 = down. */
  onMove: (delta: number) => void;
}

function NavItem({ icon, label, onClick, trailing, active = false, ariaLabel, reorder }: {
  icon: React.ReactNode;
  label: string;
  onClick: () => void;
  trailing?: React.ReactNode;
  active?: boolean;
  ariaLabel?: string;
  /** Present when the row can be reordered within its list (favorites). */
  reorder?: RowReorder;
}) {
  const button = useRef<HTMLButtonElement>(null);
  return (
    <div data-active={active} className="workspace-nav-row group flex items-center"
      draggable={reorder ? true : undefined}
      data-reorder-over={reorder?.over ?? undefined}
      onDragStart={reorder ? (e) => { e.dataTransfer.effectAllowed = "move"; e.dataTransfer.setData("text/plain", label); reorder.onDragStart(); } : undefined}
      onDragOver={reorder ? (e) => { e.preventDefault(); e.dataTransfer.dropEffect = "move"; reorder.onDragOver(); } : undefined}
      onDrop={reorder ? (e) => { e.preventDefault(); reorder.onDrop(); } : undefined}
      onDragEnd={reorder?.onDragEnd}
      style={{
        color: active ? "var(--text-primary)" : "var(--text-secondary)", fontSize: "var(--text-base)", paddingRight: trailing ? 6 : 0,
        opacity: reorder?.dragging ? 0.4 : undefined,
        boxShadow: reorder?.over ? `inset 0 ${reorder.over === "before" ? "2px" : "-2px"} 0 0 var(--color-accent)` : undefined,
      }}>
      <button ref={button} type="button" onClick={onClick} aria-current={active ? "page" : undefined} aria-label={ariaLabel}
        aria-keyshortcuts={reorder ? "Alt+Shift+ArrowUp Alt+Shift+ArrowDown" : undefined}
        title={reorder ? "Drag to reorder, or press Alt+Shift+↑/↓" : undefined}
        onKeyDown={reorder ? (e) => {
          if (!e.altKey || !e.shiftKey || (e.key !== "ArrowUp" && e.key !== "ArrowDown")) return;
          e.preventDefault();
          e.stopPropagation();
          reorder.onMove(e.key === "ArrowUp" ? -1 : 1);
          // The row keeps its identity (keyed by page id), so focus stays on it after the move.
          requestAnimationFrame(() => button.current?.focus());
        } : undefined}
        className="interactive focus-ring flex flex-1 min-w-0 items-center gap-2.5 text-left"
        style={{ minHeight: "var(--workspace-control-height)", padding: "0 10px" }}>
        <span className="flex items-center justify-center flex-shrink-0" style={{ width: 16, color: "var(--text-muted)" }}>{icon}</span>
        <span className="flex-1 truncate">{label}</span>
      </button>
      {trailing}
    </div>
  );
}

/** A compact action beside the page-tree heading: quiet at rest,
 *  gentle tint + brighter icon on hover. */
function NavActionButton({ icon, title, onClick }: { icon: React.ReactNode; title: string; onClick: () => void }) {
  return (
    <button
      onClick={event => { event.currentTarget.focus(); onClick(); }}
      title={title}
      aria-label={title}
      className="nav-action-button focus-ring flex items-center justify-center transition-colors flex-shrink-0"
      style={{
        width: 30,
        height: 30,
        borderRadius: "var(--radius-md)",
        color: "var(--text-muted)",
        background: "transparent",
      }}
      onMouseEnter={(e) => {
        e.currentTarget.style.background = "var(--glass-hover)";
        e.currentTarget.style.color = "var(--text-secondary)";
      }}
      onMouseLeave={(e) => {
        e.currentTarget.style.background = "transparent";
        e.currentTarget.style.color = "var(--text-muted)";
      }}
    >
      {icon}
    </button>
  );
}

/** Small hover-revealed action button on the right edge of a nav row. */
function RowAction({ icon, title, onClick }: { icon: React.ReactNode; title: string; onClick: () => void }) {
  return (
    <button
      onClick={(e) => {
        e.stopPropagation();
        onClick();
      }}
      title={title}
      aria-label={title}
      className="workspace-row-action interactive flex items-center justify-center transition-opacity"
      style={{ width: 28, height: 32, color: "var(--text-muted)" }}
    >
      {icon}
    </button>
  );
}

function NavSection({
  label,
  defaultOpen = false,
  open: controlledOpen,
  onToggle,
  openSignal,
  action,
  children,
}: {
  label: string;
  /** A change to a non-zero value opens the section ("show in the sidebar" needs its row on screen). */
  openSignal?: number;
  defaultOpen?: boolean;
  /** Controlled open state (synced sidebar preferences); uncontrolled otherwise. */
  open?: boolean;
  onToggle?: (open: boolean) => void;
  /** Optional control rendered on the right of the section header (e.g. refresh). */
  action?: React.ReactNode;
  children: React.ReactNode;
}) {
  const [localOpen, setLocalOpen] = useState(defaultOpen);
  const open = controlledOpen ?? localOpen;
  const section = useRef<HTMLElement>(null);
  // A section opened by its header must show what it opened: the last section (Tools) used to
  // open below the fold of the sidebar's scroller, behind the footer.
  const reveal = useRef(false);
  const setOpen = (next: boolean) => { reveal.current = next; return onToggle ? onToggle(next) : setLocalOpen(next); };
  const openRef = useRef({ open, onToggle });
  openRef.current = { open, onToggle };
  useEffect(() => {
    if (!openSignal || openRef.current.open) return;
    if (openRef.current.onToggle) openRef.current.onToggle(true); else setLocalOpen(true);
  }, [openSignal]);
  useEffect(() => {
    if (!open || !reveal.current) return;
    reveal.current = false;
    const el = section.current;
    if (!el) return;
    const reduce = document.documentElement.classList.contains("reduce-motion") || window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
    const behavior: ScrollBehavior = reduce ? "auto" : "smooth";
    el.scrollIntoView({ block: "nearest", behavior });
    // Rows above can still arrive after the click — a Recent entry is recorded only after its
    // access check, the page tree loads late — and push the section we just revealed back under
    // the footer. Follow the section while the sidebar settles; stop as soon as the person
    // scrolls, types or clicks, so their own scrolling is never fought.
    let scroller = el.parentElement;
    while (scroller && !/(auto|scroll)/.test(getComputedStyle(scroller).overflowY)) scroller = scroller.parentElement;
    if (!scroller) return;
    const box = scroller;
    const place = () => { const r = el.getBoundingClientRect(); return `${Math.round(r.top - box.getBoundingClientRect().top + box.scrollTop)}:${Math.round(r.height)}`; };
    let last = place();
    let frame = 0;
    const until = performance.now() + 2000;
    const tick = () => {
      const now = place();
      if (now !== last) { last = now; el.scrollIntoView({ block: "nearest", behavior }); }
      frame = performance.now() < until ? requestAnimationFrame(tick) : 0;
    };
    frame = requestAnimationFrame(tick);
    const stop = () => { cancelAnimationFrame(frame); frame = 0; };
    const events = ["wheel", "touchstart", "pointerdown", "keydown"] as const;
    for (const type of events) box.addEventListener(type, stop, { passive: true });
    return () => { stop(); for (const type of events) box.removeEventListener(type, stop); };
  }, [open]);

  return (
    <section ref={section} aria-label={label} style={{ marginTop: 16, scrollMarginBottom: 20 }}>
      {/* Header row: the toggle takes the full width; the action sits beside it
          (kept outside the toggle <button> so it's not a nested button). */}
      <div className="flex items-center group" style={{ paddingRight: 4 }}>
        <button
          aria-expanded={open}
          onClick={() => setOpen(!open)}
          className="interactive flex-1 flex items-center gap-1"
          style={{
            minHeight: 32,
            padding: "0 6px",
            fontSize: "var(--text-xs)",
            fontWeight: 600,
            textTransform: "none",
            letterSpacing: "0.01em",
            color: "var(--text-muted)",
          }}
        >
          <ChevronRight
            size={12}
            style={{ transform: open ? "rotate(90deg)" : "none", transition: "transform var(--transition-fast)" }}
          />
          {label}
        </button>
        <span className="workspace-section-actions">{action}</span>
      </div>
      {open && <div style={{ marginTop: 1 }}>{children}</div>}
    </section>
  );
}

/**
 * Refreshes the vault tree on demand. Notes created out-of-band (e.g. by the
 * agent writing straight to Parachute) don't push an invalidation into the
 * client, so the sidebar can lag until reload — this refetches it immediately.
 * Refetches all *active* vault queries so the open note/graph update too, and
 * spins the icon until the refetch settles.
 */
function RefreshNavButton() {
  const queryClient = useQueryClient();
  const [spinning, setSpinning] = useState(false);

  const refresh = async () => {
    if (spinning) return;
    setSpinning(true);
    try {
      await queryClient.refetchQueries({ queryKey: ["vault"], type: "active" });
    } finally {
      setSpinning(false);
    }
  };

  return (
    <button
      onClick={refresh}
      title="Refresh vault"
      aria-label="Refresh"
      aria-busy={spinning || undefined}
      className="nav-action-button interactive flex items-center justify-center"
      style={{ width: 28, height: 32, color: "var(--text-muted)" }}
    >
      <RefreshCw size={12} className={spinning ? "animate-spin" : ""} />
    </button>
  );
}

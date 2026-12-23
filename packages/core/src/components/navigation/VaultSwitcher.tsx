// VaultSwitcher — an Obsidian-style active-vault selector for the bottom of the
// side nav. Shows the current vault; click to open an upward popover listing the
// other configured vaults (switch repoints the whole app) plus a "Manage vaults"
// entry that opens the Network → Vaults surface (create/link a vault there).
//
// Only renders when the shell exposes the multi-vault seam (web owner). On the
// desktop shell (no listVaults) it returns null, so the footer keeps its plain
// New button.
import { useEffect, useRef, useState } from "react";
import { ChevronsUpDown, Check, Database, Settings2, Boxes } from "lucide-react";
import { useCollabSharing, useVaultChangeSignal, type VaultSummary, type WorkspaceEntity } from "../../data/CollabSharing";

export function VaultSwitcher({ onManage, placement = "above" }: { onManage: () => void; placement?: "above" | "below" }) {
  const sharing = useCollabSharing();
  const vaultSignal = useVaultChangeSignal();
  const [vaults, setVaults] = useState<VaultSummary[]>([]);
  const [workspaces, setWorkspaces] = useState<WorkspaceEntity[]>([]);
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!sharing?.listVaults) return;
    let alive = true;
    sharing
      .listVaults()
      .then((v) => alive && setVaults(v))
      .catch(() => {});
    // Workspaces (owner only) — for the workspace switcher section.
    if (sharing.listWorkspaceEntities && sharing.setActiveWorkspace) {
      sharing.listWorkspaceEntities().then((w) => alive && setWorkspaces(w)).catch(() => {});
    }
    return () => {
      alive = false;
    };
    // Re-load (and re-read the active vault) after a soft vault switch.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sharing, vaultSignal]);

  // Close on outside click / Escape.
  useEffect(() => {
    if (!open) return;
    const onDoc = (e: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && setOpen(false);
    document.addEventListener("mousedown", onDoc);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDoc);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);

  if (!sharing?.listVaults) return null;

  const activeId = sharing.getActiveVault?.() ?? null;
  const active = vaults.find((v) => (activeId ? v.id === activeId : v.active)) ?? vaults[0];

  const switchTo = (v: VaultSummary) => {
    setOpen(false);
    if (v.id === active?.id) return;
    sharing.setActiveVault?.(v.id); // persists + reloads
  };

  const activeWorkspaceId = sharing.getActiveWorkspace?.() ?? null;
  const showWorkspaces = workspaces.length > 0 && !!sharing.setActiveWorkspace;
  const switchWorkspace = (w: WorkspaceEntity) => {
    setOpen(false);
    if (w.id === activeWorkspaceId) return;
    // Switch workspace, and land on its first vault (the vault list is scoped to
    // the workspace server-side, so keep the active vault inside it).
    sharing.setActiveWorkspace?.(w.id);
    if (w.vaults[0]) sharing.setActiveVault?.(w.vaults[0].id);
  };

  return (
    <div ref={rootRef} style={{ position: "relative", flex: 1, minWidth: 0 }}>
      <button
        onClick={() => setOpen((o) => !o)}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label="Switch vault"
        title="Switch vault"
        className="focus-ring"
        style={{
          width: "100%",
          display: "flex",
          alignItems: "center",
          gap: 8,
          minHeight: 42,
          padding: "0 8px",
          borderRadius: "var(--radius-md)",
          background: open ? "var(--glass-hover)" : "transparent",
          border: "1px solid var(--glass-border)",
          cursor: "pointer",
          color: "var(--text-primary)",
          minWidth: 0,
        }}
        onMouseEnter={(e) => (e.currentTarget.style.background = "var(--glass-hover)")}
        onMouseLeave={(e) => (e.currentTarget.style.background = open ? "var(--glass-hover)" : "transparent")}
      >
        <Database size={16} style={{ flexShrink: 0, color: "var(--text-muted)" }} />
        <span
          style={{
            flex: 1,
            minWidth: 0,
            overflow: "hidden",
            textOverflow: "ellipsis",
            whiteSpace: "nowrap",
            textAlign: "left",
            fontSize: "var(--text-base)",
            fontWeight: 550,
          }}
        >
          {active?.label ?? "Vault"}
        </span>
        <ChevronsUpDown size={14} style={{ flexShrink: 0, color: "var(--text-muted)" }} />
      </button>

      {open && (
        <div
          role="menu"
          style={{
            position: "absolute",
            ...(placement === "below" ? { top: "calc(100% + 6px)" } : { bottom: "calc(100% + 6px)" }),
            left: 0,
            right: 0,
            background: "var(--bg-surface)",
            border: "1px solid var(--glass-border)",
            borderRadius: "var(--radius-md)",
            boxShadow: "0 8px 28px rgba(0,0,0,0.28)",
            padding: 4,
            zIndex: 50,
            maxHeight: 320,
            overflowY: "auto",
          }}
        >
          {showWorkspaces && (
            <>
              <div style={{ fontSize: "var(--text-xs)", textTransform: "uppercase", letterSpacing: "0.06em", fontWeight: 600, color: "var(--text-muted)", padding: "6px 8px 4px" }}>
                Workspace
              </div>
              {workspaces.map((w) => {
                const isActive = activeWorkspaceId ? w.id === activeWorkspaceId : w.isDefault;
                return (
                  <button
                    key={w.id}
                    role="menuitem"
                    onClick={() => switchWorkspace(w)}
                    style={{ width: "100%", display: "flex", alignItems: "center", gap: 8, padding: "7px 8px", borderRadius: "var(--radius-md)", border: "none", background: "transparent", cursor: "pointer", textAlign: "left", color: "var(--text-primary)" }}
                    onMouseEnter={(e) => (e.currentTarget.style.background = "var(--glass-hover)")}
                    onMouseLeave={(e) => (e.currentTarget.style.background = "transparent")}
                  >
                    <Boxes size={14} style={{ flexShrink: 0, color: "var(--text-muted)" }} />
                    <span style={{ flex: 1, minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", fontSize: "var(--text-base)" }}>{w.name}</span>
                    {isActive && <Check size={14} style={{ flexShrink: 0, color: "var(--color-accent)" }} />}
                  </button>
                );
              })}
              <div style={{ height: 1, background: "var(--glass-border)", margin: "4px 0" }} />
            </>
          )}
          <div
            style={{
              fontSize: "var(--text-xs)",
              textTransform: "uppercase",
              letterSpacing: "0.06em",
              fontWeight: 600,
              color: "var(--text-muted)",
              padding: "6px 8px 4px",
            }}
          >
            Vaults
          </div>
          {vaults.map((v) => {
            const isActive = v.id === active?.id;
            return (
              <button
                key={v.id}
                role="menuitem"
                onClick={() => switchTo(v)}
                style={{
                  width: "100%",
                  display: "flex",
                  alignItems: "center",
                  gap: 8,
                  padding: "7px 8px",
                  borderRadius: "var(--radius-md)",
                  border: "none",
                  background: "transparent",
                  cursor: "pointer",
                  textAlign: "left",
                  color: "var(--text-primary)",
                }}
                onMouseEnter={(e) => (e.currentTarget.style.background = "var(--glass-hover)")}
                onMouseLeave={(e) => (e.currentTarget.style.background = "transparent")}
              >
                <Database size={14} style={{ flexShrink: 0, color: "var(--text-muted)" }} />
                <span
                  style={{
                    flex: 1,
                    minWidth: 0,
                    overflow: "hidden",
                    textOverflow: "ellipsis",
                    whiteSpace: "nowrap",
                    fontSize: "var(--text-base)",
                  }}
                >
                  {v.label}
                </span>
                {isActive && <Check size={14} style={{ flexShrink: 0, color: "var(--color-accent)" }} />}
              </button>
            );
          })}

          <div style={{ height: 1, background: "var(--glass-border)", margin: "4px 0" }} />

          <button
            role="menuitem"
            aria-label="Manage workspaces & vaults…"
            onClick={() => {
              setOpen(false);
              onManage();
            }}
            style={{
              width: "100%",
              display: "flex",
              alignItems: "center",
              gap: 8,
              padding: "7px 8px",
              borderRadius: "var(--radius-md)",
              border: "none",
              background: "transparent",
              cursor: "pointer",
              textAlign: "left",
              color: "var(--text-secondary)",
            }}
            onMouseEnter={(e) => (e.currentTarget.style.background = "var(--glass-hover)")}
            onMouseLeave={(e) => (e.currentTarget.style.background = "transparent")}
          >
            {/* One line in the 214 px menu: the gear says "manage", the name stays whole for assistive tech. */}
            <Settings2 size={14} style={{ flexShrink: 0 }} aria-hidden="true" />
            <span style={{ flex: 1, minWidth: 0, fontSize: "var(--text-base)", whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>Workspaces & vaults…</span>
          </button>
        </div>
      )}
    </div>
  );
}

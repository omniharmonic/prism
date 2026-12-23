import { useEffect, useMemo, useRef, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { X } from "lucide-react";
import { APP_SHORTCUTS as K, PENDING_SHORTCUTS, inNativeShell, shortcutAvailable, type AppShortcut } from "../../lib/shortcuts";
import "./editor-blocks.css";

/**
 * Keyboard shortcut sheet (NP-ED-07): every editor, navigation and database
 * shortcut, written for the current platform. Opens with ⌘⇧/ (Ctrl+Shift+/)
 * anywhere — the editor included —, with a bare `?` outside text fields, with ⌘/
 * OUTSIDE a block (NP-ED-07's own words), and from "Keyboard Shortcuts" in the
 * command bar. With the caret in an editable block ⌘/ is that block's menu
 * (NP-ED-06, as in Notion) — `BlockHandles` takes the key first. The sheet says so:
 * ⌘/ is listed once, as the block menu, and the sheet's row names the exception.
 * App-level keys come from `lib/shortcuts.ts`.
 *
 * Self-mounting: `openShortcutSheet()` renders into its own root on <body>, so
 * every surface (workspace, share page, fixtures) gets it without a host mount.
 */
const isMac = typeof navigator !== "undefined" && /Mac|iPhone|iPad/.test(navigator.platform);

/** "Mod-Shift-K" → "⌘⇧K" on Apple platforms, "Ctrl+Shift+K" elsewhere. */
export function formatShortcut(spec: string): string {
  const names: Record<string, [string, string]> = {
    Mod: ["⌘", "Ctrl"], Alt: ["⌥", "Alt"], Shift: ["⇧", "Shift"], Enter: ["↵", "Enter"], Up: ["↑", "↑"], Down: ["↓", "↓"],
    Left: ["←", "←"], Right: ["→", "→"], Backspace: ["⌫", "Backspace"], Esc: ["Esc", "Esc"], Tab: ["Tab", "Tab"], Space: ["Space", "Space"],
  };
  const parts = spec.split("-").map((p) => (p === "" ? "-" : p));
  return parts.map((p) => names[p]?.[isMac ? 0 : 1] ?? (p.length === 1 ? p.toUpperCase() : p)).join(isMac ? "" : "+");
}

interface Row {
  label: string;
  keys: string[];
  literal?: boolean;
  /** Listed only in a native shell (the browser keeps the key). */
  native?: boolean;
  /** Listed only where this app-level binding works (`shortcutAvailable`: ⌘N is the native app's). */
  only?: AppShortcut;
  /** Not bound yet (its feature is on another branch): never rendered. */
  pending?: boolean;
}
interface Section { title: string; rows: Row[] }

const k = (label: string, ...keys: string[]): Row => ({ label, keys });
const typed = (label: string, ...keys: string[]): Row => ({ label, keys, literal: true });

const BASE_SECTIONS: Section[] = [
  { title: "Text formatting", rows: [
    k("Bold", "Mod-B"), k("Italic", "Mod-I"), k("Underline", "Mod-U"), k("Strikethrough", "Mod-Shift-S"), k("Inline code", "Mod-E"),
    k("Link (with text selected)", "Mod-K"), k("Highlight (last colour)", "Mod-Shift-H"), k("Undo", "Mod-Z"), k("Redo", "Mod-Shift-Z"),
  ] },
  { title: "Blocks", rows: [
    k("Insert a block", "/"), k("Block menu / Turn into (caret in a block)", K.blockMenu), k("Select the current block", "Esc"),
    k("Move the block selection", "Up", "Down"), k("Extend the block selection", "Shift-Up", "Shift-Down"),
    k("Move block up", "Mod-Shift-Up", "Alt-Shift-Up"), k("Move block down", "Mod-Shift-Down", "Alt-Shift-Down"),
    k("Duplicate block", "Mod-D"), k("Delete selected blocks", "Backspace"), k("Edit the selected block", "Enter"),
    k("Check a to-do / open a toggle", "Mod-Enter"), k("Nest / un-nest a list item", "Tab", "Shift-Tab"),
    k("Text", "Mod-Alt-0"), k("Heading 1–3", "Mod-Alt-1", "Mod-Alt-2", "Mod-Alt-3"),
    k("Bulleted list", "Mod-Shift-8"), k("Numbered list", "Mod-Shift-7"), k("To-do list", "Mod-Shift-9"), k("Quote", "Mod-Shift-B"), k("Code block", "Mod-Alt-C"),
  ] },
  { title: "Markdown while typing", rows: [
    typed("Heading 1–3", "#", "##", "###"), typed("Bulleted list", "-", "*", "+"), typed("Numbered list", "1."), typed("To-do", "[]"),
    typed("Quote", ">"), typed("Toggle", ">>"), typed("Code block", "```"), typed("Divider", "---"),
    typed("Bold / italic", "**text**", "*text*"), typed("Code / strikethrough", "`text`", "~~text~~"),
    typed("Link to a page", "[["), typed("Mention a person, page or date", "@"),
  ] },
  { title: "Find", rows: [
    k("Find in page", K.find), k("Find and replace", K.replace), k("Next / previous match", "Enter", "Shift-Enter"),
  ] },
  { title: "Navigation", rows: [
    k("Quick find (no text selected)", K.quickFind), { label: "New page", keys: [K.newPage], only: "newPage" }, k("Save now", K.save), k("Ask agent about the selection", K.askAgent),
    k("Toggle sidebar", K.toggleSidebar), k("Toggle side panel", K.toggleSidePanel), k("Back / forward", K.navBack, K.navForward),
    k("Settings", K.settings), k("Toggle theme", K.toggleTheme), k("Close tab", K.closeTab), k(`Keyboard shortcuts (also ${formatShortcut(K.blockMenu)} outside a block)`, K.shortcutSheet, "?"),
  ] },
  { title: "Databases", rows: [
    k("Select all rows (table)", "Mod-A"), k("Select a range of rows", "Shift-Click"), k("Open a row in a new tab", "Mod-Click"),
    k("Close the row peek / clear selection", "Esc"), k("Next cell (simple table)", "Tab"), k("Previous cell (simple table)", "Shift-Tab"),
  ] },
];

/** Every section, with the rows from `PENDING_SHORTCUTS` whose feature has been bound (`pending: false`) added. */
export const SHORTCUT_SECTIONS: Section[] = BASE_SECTIONS.map((s) => ({
  ...s,
  rows: [...s.rows, ...PENDING_SHORTCUTS.filter((p) => p.section === s.title && !p.pending).map((p): Row => ({ label: p.label, keys: p.keys, literal: p.literal, native: p.native }))],
}));

/** The sections as shown HERE: a binding that cannot work in this shell (⌘N in a browser tab) is not listed. */
export function visibleShortcutSections(): Section[] {
  return SHORTCUT_SECTIONS.map((s) => ({ ...s, rows: s.rows.filter((r) => (!r.only || shortcutAvailable(r.only)) && (!r.native || inNativeShell())) }));
}

function Sheet({ onClose }: { onClose: () => void }) {
  const [query, setQuery] = useState("");
  const search = useRef<HTMLInputElement>(null);
  const restore = useRef<HTMLElement | null>(document.activeElement as HTMLElement | null);
  useEffect(() => {
    search.current?.focus();
    const back = restore.current;
    return () => { back?.focus?.({ preventScroll: true }); };
  }, []);
  const sections = useMemo(() => {
    const q = query.trim().toLowerCase();
    const all = visibleShortcutSections();
    if (!q) return all;
    return all.map((s) => ({ ...s, rows: s.rows.filter((r) => `${r.label} ${r.keys.map((x) => (r.literal ? x : formatShortcut(x))).join(" ")} ${s.title}`.toLowerCase().includes(q)) })).filter((s) => s.rows.length);
  }, [query]);
  return (
    <div className="prism-shortcuts-backdrop" onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div
        className="prism-shortcuts"
        role="dialog"
        aria-modal="true"
        aria-label="Keyboard shortcuts"
        onKeyDown={(e) => {
          if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); onClose(); }
          if (e.key === "Tab") {
            // Two focusable controls: keep Tab inside the sheet.
            const els = Array.from(e.currentTarget.querySelectorAll<HTMLElement>("input, button"));
            const i = els.indexOf(document.activeElement as HTMLElement);
            e.preventDefault();
            els[(i + (e.shiftKey ? -1 : 1) + els.length) % els.length]?.focus();
          }
        }}
      >
        <div className="prism-shortcuts-head">
          <h2>Keyboard shortcuts</h2>
          <input ref={search} type="search" aria-label="Search shortcuts" placeholder="Search shortcuts…" value={query} onChange={(e) => setQuery(e.target.value)} />
          <button type="button" aria-label="Close keyboard shortcuts" onClick={onClose}><X size={16} aria-hidden="true" /></button>
        </div>
        <div className="prism-shortcuts-body focus-ring" tabIndex={0} role="group" aria-label="Shortcuts">
          {sections.length === 0 && <p role="status" style={{ color: "var(--text-muted)", fontSize: "var(--text-sm)" }}>No shortcut matches “{query}”.</p>}
          {sections.map((s) => (
            <section key={s.title} aria-label={s.title}>
              <h3>{s.title}</h3>
              <dl>
                {s.rows.map((r) => (
                  <div className="prism-shortcuts-row" key={r.label}>
                    <dt>{r.label}</dt>
                    <dd>{r.keys.map((key, i) => <span key={key}>{i > 0 && <span aria-hidden="true"> · </span>}<kbd>{r.literal ? key : formatShortcut(key)}</kbd></span>)}</dd>
                  </div>
                ))}
              </dl>
            </section>
          ))}
        </div>
      </div>
    </div>
  );
}

let root: Root | null = null;
let host: HTMLDivElement | null = null;

export function closeShortcutSheet(): void {
  root?.unmount();
  host?.remove();
  root = null;
  host = null;
}

export function openShortcutSheet(): void {
  if (root || typeof document === "undefined") return;
  host = document.createElement("div");
  host.setAttribute("data-prism-shortcuts", "");
  document.body.appendChild(host);
  root = createRoot(host);
  root.render(<Sheet onClose={closeShortcutSheet} />);
}

// ⌘⇧/ (Ctrl+Shift+/) anywhere, the editor included; a bare "?" wherever it would not type a character;
// ⌘/ wherever no block took it (BlockHandles listens first, in the capture phase, and prevents it).
let installed = false;
export function installShortcutSheetKey(): void {
  if (installed || typeof window === "undefined") return;
  installed = true;
  window.addEventListener("keydown", (event) => {
    if (event.defaultPrevented || event.altKey) return;
    const mod = isMac ? event.metaKey : event.ctrlKey;
    const slash = event.code === "Slash" || event.key === "/" || event.key === "?";
    const target = event.target as HTMLElement | null;
    const field = !!target?.closest?.('input, textarea, select, [contenteditable="true"]');
    const chord = slash && mod; // ⌘⇧/ — and ⌘/ when no block menu took it (defaultPrevented above)
    const bare = event.key === "?" && !event.metaKey && !event.ctrlKey && !field; // "?" types in a field
    if (!chord && !bare) return;
    if (chord && field && !target!.closest(".tiptap, [data-prism-shortcuts]")) return; // typing in a form field (the sheet's own search box still closes it)
    if (chord && !event.shiftKey && target?.closest?.('[role="menu"]')) return; // ⌘/ again inside the block menu it opened
    if (!root && document.querySelector('dialog[open], [role="dialog"][aria-modal="true"]')) return; // another modal owns the moment
    event.preventDefault();
    if (root) closeShortcutSheet(); else openShortcutSheet();
  });
}
installShortcutSheetKey();

/**
 * The conversions whose cost depends on NOTE CONTENT: Markdown → HTML (marked),
 * HTML → Markdown (turndown), HTML ⇄ ProseMirror JSON (TipTap over happy-dom)
 * and the Yjs seed of a document. Pure functions of their input.
 *
 * This module is loaded in TWO places and must behave identically in both: the
 * conversion worker thread (transfer/worker.ts) and — for small, pre-checked
 * inputs only — the main thread (convert/service.ts, which is the ONLY main-thread
 * caller). It must never import the database, the config or the network.
 *
 * Costs measured on the 16 GB host under load (see docs in CLAUDE.md "Content
 * conversion"): marked is quadratic on emphasis runs, turndown and the
 * ProseMirror DOM parser recurse per nesting level (stack overflow ~2,000 deep),
 * and even ORDINARY content costs seconds per megabyte in generateJSON /
 * generateHTML — so nothing here may run on the server's event loop unbounded.
 */
import { Window } from "happy-dom";
import * as Y from "yjs";
import { generateJSON, generateHTML, getSchema } from "@tiptap/core";
import { prosemirrorJSONToYDoc } from "@tiptap/y-tiptap";
import { collabExtensions, resolveNodeSuggestionsInDoc } from "@prism/core/editor-schema";
import { hasSuggestions, resolveSuggestions, type PmNode } from "../suggestions";
import { addTaskListRule, taskListsInHtml } from "@prism/core/task-lists";
import { marked } from "marked";
import TurndownService from "turndown";
import { newExportTurndown } from "../transfer/export-markdown";
import { normalizeLineBreaks } from "./precheck";

// TipTap's generate{JSON,HTML} need a DOM at call time; provide a lightweight
// one. (These globals are read when the functions run, never at import.)
// It only parses: a note's own `<iframe>`, stylesheet or script must never make the server fetch
// an address the note names (by default happy-dom loads iframes and stylesheets while parsing).
const _win = new Window({
  settings: {
    disableJavaScriptFileLoading: true,
    disableCSSFileLoading: true,
    disableIframePageLoading: true,
    handleDisabledFileLoadingAsSuccess: true,
    navigation: { disableMainFrameNavigation: true, disableChildFrameNavigation: true, disableChildPageNavigation: true },
    fetch: { interceptor: { beforeAsyncRequest: async ({ window }) => new window.Response("", { status: 403 }) } },
  },
});
const g = globalThis as unknown as Record<string, unknown>;
g.window ??= _win;
g.document ??= _win.document;
g.DOMParser ??= _win.DOMParser;

/** TipTap's default XML fragment name. */
export const FIELD = "default";
export const exts = collabExtensions();
export const schema = getSchema(exts);

/** A ProseMirror document as JSON (the shared collab schema). */
export type DocJson = { type: string; content?: unknown[]; [k: string]: unknown };

/** Collab's rule: a body that starts with `<` is stored HTML, anything else is Markdown. */
export const isStoredHtml = (content: string): boolean => content.trim().startsWith("<");

// Every text entry point below normalises line breaks FIRST (`\r\n?` → `\n`, the
// one function the pre-check uses too — idempotent, so the service's own call
// costs nothing here): what a parser reads is byte for byte what was pre-checked,
// in the worker as on the main thread.

/**
 * Markdown → HTML, exactly as collab seeds a document (marked defaults, unsanitised) — plus GFM
 * task items: a list whose every item is `- [ ]` / `- [x]` becomes the editor's to-do list
 * (`taskListsInHtml`, one linear pass over marked's output; nothing new is parsed).
 */
export function markdownToHtmlSync(md: string): string {
  return taskListsInHtml(marked.parse(normalizeLineBreaks(md)) as string);
}

/** A note body (stored HTML, or Markdown) → ProseMirror JSON. */
export function contentToDocJsonSync(content: string): DocJson {
  const src = normalizeLineBreaks(content ?? "");
  const html = isStoredHtml(src) ? src : markdownToHtmlSync(src);
  return generateJSON(html || "<p></p>", exts) as DocJson;
}

/** HTML → ProseMirror JSON, with no Markdown step (the suggestion helpers' parse). */
export function htmlToDocJsonSync(html: string): DocJson {
  return generateJSON(normalizeLineBreaks(html), exts) as DocJson;
}

/** ProseMirror JSON → the HTML a collab store writes. */
export function docJsonToHtmlSync(json: unknown): string {
  return generateHTML(json as never, exts);
}

/** A note body → the encoded state of a fresh Y.Doc holding it in the shared fragment. */
export function contentToSeedSync(content: string): Uint8Array {
  return Y.encodeStateAsUpdate(prosemirrorJSONToYDoc(schema, contentToDocJsonSync(content), FIELD));
}

/**
 * Stored HTML as the page reads with its PENDING suggestions not applied: suggested insertions
 * (text, paragraph breaks, line breaks, chips) left out, suggested deletions kept as plain
 * content. Markdown cannot say "suggested", and turndown reads a suggestion span as its text —
 * so a page with a pending replacement came out with the old AND the new words run together
 * ("IntroOutro", `const a = 12;` in a fenced block). Every HTML → Markdown conversion goes
 * through this first; HTML without a suggestion is returned as it is (nothing is parsed).
 */
export function rejectPendingSuggestionsSync(html: string): string {
  if (html.indexOf("data-suggestion") === -1) return html;
  const json = htmlToDocJsonSync(html) as PmNode;
  if (!hasSuggestions(json, null)) return html;
  const marksDone = resolveSuggestions(json, null, "reject");
  const done = hasSuggestions(marksDone, null) ? (resolveNodeSuggestionsInDoc(schema.nodeFromJSON(marksDone), null, "reject").toJSON() as PmNode) : marksDone;
  return docJsonToHtmlSync(done);
}

let blocksTurndown: TurndownService | null = null;
/**
 * HTML → Markdown for blocks appended to a Markdown-bodied page ("Move to").
 * Prism blocks Markdown cannot say (callouts, files, embeds, sub-page rows,
 * databases, toggles, columns) stay as HTML blocks — valid in Markdown, and
 * exactly what the editor parses back.
 */
export function blocksHtmlToMarkdownSync(html: string): string {
  if (!blocksTurndown) {
    type Kept = { nodeName: string; outerHTML?: string; isBlock?: boolean; getAttribute(name: string): string | null };
    const kept = (node: Kept) => (node.nodeName === "DIV" && (!!node.getAttribute("data-type") || !!node.getAttribute("data-prism-database"))) || node.nodeName === "DETAILS";
    blocksTurndown = addTaskListRule(new TurndownService({
      headingStyle: "atx", codeBlockStyle: "fenced", bulletListMarker: "-",
      // Turndown drops an element with no text BEFORE it asks `keep` — and a sub-page row, a file, an embed or
      // a database block is exactly that: an empty <div> whose attributes are the block. They were lost on the
      // way into a Markdown page (and "Move to" then removed the original). Kept blocks stay, text or not.
      blankReplacement: ((_content: string, node: Kept) => (kept(node) && node.outerHTML ? `\n\n${node.outerHTML}\n\n` : node.isBlock ? "\n\n" : "")) as never,
    }));
    blocksTurndown.keep(kept as never);
  }
  return blocksTurndown.turndown(rejectPendingSuggestionsSync(normalizeLineBreaks(html)));
}

let plainTurndown: TurndownService | null = null;
/** HTML → Markdown for an agent reading a document note (the MCP resource's flavour). */
export function htmlToMarkdownSync(html: string): string {
  // To-do items are written `- [x]` / `- [ ]` (the reader above makes to-dos of them again).
  plainTurndown ??= addTaskListRule(new TurndownService({ headingStyle: "atx", codeBlockStyle: "fenced" }));
  return plainTurndown.turndown(rejectPendingSuggestionsSync(normalizeLineBreaks(html)));
}

let exportTurndown: ReturnType<typeof newExportTurndown> | null = null;
/** External document export, preserving tables/tasks and excluding unaccepted suggestions. */
export function exportHtmlToMarkdownSync(html: string): string {
  exportTurndown ??= newExportTurndown();
  return exportTurndown.turndown(rejectPendingSuggestionsSync(normalizeLineBreaks(html)));
}

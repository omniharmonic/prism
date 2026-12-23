import { useEditorState, type Editor } from "@tiptap/react";
import { nodeSuggestionOf } from "../../editor/suggestionNodes";
import {
  Bold,
  Italic,
  Strikethrough,
  Code,
  Heading1,
  Heading2,
  Heading3,
  List,
  ListOrdered,
  ListChecks,
  Quote,
  Link as LinkIcon,
  PencilLine,
  Check,
  X,
} from "lucide-react";
import { DocumentOutline } from "./DocumentOutline";
import { FormattingBar } from "./FormattingBar";
import { requestEditorPrompt } from "../../lib/tiptap/editorPrompt";

/**
 * Slim formatting toolbar for the collaborative editor. Two groups —
 * formatting (left) and mode/review (right) — so it wraps as coherent units,
 * never a lone button on a second row. Only exposes commands present in the
 * shared collab schema. Per-suggestion accept/reject lives in the inline bubble;
 * the review buttons here are bulk (accept/reject all).
 */
export function CollabToolbar({
  editor,
  suggesting = false,
  onSetSuggesting,
  canReview = false,
  status,
  trailing,
}: {
  editor: Editor;
  suggesting?: boolean;
  onSetSuggesting?: (on: boolean) => void;
  canReview?: boolean;
  /** The page's chrome row (a phone): see `FormattingBar`. */
  status?: React.ReactNode;
  trailing?: React.ReactNode;
}) {
  const hasSuggestions = useEditorState({ editor, selector: ({ editor }) => {
    let found = false;
    editor.state.doc.descendants(node => {
      if (found) return false;
      found = !!nodeSuggestionOf(node) || node.marks.some(mark => mark.type.name === "insertion" || mark.type.name === "deletion");
      return !found;
    });
    return found;
  } });
  const c = () => editor.chain().focus();

  const Btn = ({
    on,
    active,
    children,
    label,
  }: {
    on: () => void;
    active?: boolean;
    children: React.ReactNode;
    label: string;
  }) => (
    <button
      type="button"
      title={label}
      aria-label={label}
      aria-pressed={active}
      onMouseDown={(e) => e.preventDefault()}
      onClick={on}
      style={{
        display: "inline-flex",
        alignItems: "center",
        justifyContent: "center",
        width: 32,
        height: 32,
        borderRadius: "var(--radius-md)",
        border: "none",
        cursor: "pointer",
        transition: "background 120ms, color 120ms",
        color: active ? "#fff" : "var(--text-muted)",
        background: active ? "var(--color-accent)" : "transparent",
      }}
      onMouseEnter={(e) => {
        if (!active) e.currentTarget.style.background = "var(--glass-hover)";
      }}
      onMouseLeave={(e) => {
        if (!active) e.currentTarget.style.background = "transparent";
      }}
    >
      {children}
    </button>
  );

  const Sep = () => <span style={{ width: 1, height: 18, background: "var(--glass-border)", margin: "0 2px" }} />;

  return (
    <FormattingBar status={status} trailing={trailing} navigation={<DocumentOutline editor={editor} />} reviewControls={(onSetSuggesting || canReview || suggesting) && (
        <div style={{ display: "flex", alignItems: "center", gap: 4, flexShrink: 0 }}>
          {onSetSuggesting ? (
            <button
              type="button"
              title={suggesting ? "Suggesting — your changes are tracked" : "Switch to suggesting"}
              className="document-mode-toggle focus-ring"
              data-suggesting={suggesting || undefined}
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => onSetSuggesting(!suggesting)}
            >
              {/* The look is CSS (`FormattingBar.css`): a bordered 32 px button on a desktop, a quiet
                  item of the row's one control height on a phone. */}
              <span className="document-mode-chip"><PencilLine size={14} aria-hidden="true" />{suggesting ? "Suggesting" : "Editing"}</span>
            </button>
          ) : suggesting ? (
            <span style={{ display: "inline-flex", alignItems: "center", gap: 5, fontSize: "var(--text-sm)", fontWeight: 600, color: "#22c55e", padding: "0 6px" }}>
              <PencilLine size={14} /> Suggesting
            </span>
          ) : null}

          {canReview && hasSuggestions && (
            <>
              {/* Labelled: a bare green tick and red cross did not say they act on EVERY suggestion. */}
              <button type="button" className="document-review-all" title="Accept all suggestions" aria-label="Accept all suggestions" onMouseDown={(e) => e.preventDefault()} onClick={() => c().acceptAllSuggestions().run()}>
                <Check size={16} color="var(--color-success)" aria-hidden="true" /> <span>Accept all</span>
              </button>
              <button type="button" className="document-review-all" title="Reject all suggestions" aria-label="Reject all suggestions" onMouseDown={(e) => e.preventDefault()} onClick={() => c().rejectAllSuggestions().run()}>
                <X size={16} color="var(--color-danger)" aria-hidden="true" /> <span>Reject all</span>
              </button>
            </>
          )}
        </div>
      )}>
        <Btn label="Bold" on={() => c().toggleBold().run()} active={editor.isActive("bold")}><Bold size={16} /></Btn>
        <Btn label="Italic" on={() => c().toggleItalic().run()} active={editor.isActive("italic")}><Italic size={16} /></Btn>
        <Btn label="Strikethrough" on={() => c().toggleStrike().run()} active={editor.isActive("strike")}><Strikethrough size={16} /></Btn>
        <Btn label="Code" on={() => c().toggleCode().run()} active={editor.isActive("code")}><Code size={16} /></Btn>
        <Sep />
        <Btn label="Heading 1" on={() => c().toggleHeading({ level: 1 }).run()} active={editor.isActive("heading", { level: 1 })}><Heading1 size={16} /></Btn>
        <Btn label="Heading 2" on={() => c().toggleHeading({ level: 2 }).run()} active={editor.isActive("heading", { level: 2 })}><Heading2 size={16} /></Btn>
        <Btn label="Heading 3" on={() => c().toggleHeading({ level: 3 }).run()} active={editor.isActive("heading", { level: 3 })}><Heading3 size={16} /></Btn>
        <Sep />
        <Btn label="Bullet list" on={() => c().toggleBulletList().run()} active={editor.isActive("bulletList")}><List size={16} /></Btn>
        <Btn label="Numbered list" on={() => c().toggleOrderedList().run()} active={editor.isActive("orderedList")}><ListOrdered size={16} /></Btn>
        <Btn label="Task list" on={() => c().toggleTaskList().run()} active={editor.isActive("taskList")}><ListChecks size={16} /></Btn>
        <Btn label="Quote" on={() => c().toggleBlockquote().run()} active={editor.isActive("blockquote")}><Quote size={16} /></Btn>
        <Btn
          label="Link"
          active={editor.isActive("link")}
          on={() => requestEditorPrompt(editor, "link", (editor.getAttributes("link").href as string | undefined) ?? undefined)}
        >
          <LinkIcon size={16} />
        </Btn>
    </FormattingBar>
  );
}

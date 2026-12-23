import type { ReactNode } from "react";
import { Type, Heading1, Heading2, Heading3, List, ListOrdered, ListChecks, Quote, Code2, MessageSquareText, ChevronRight } from "lucide-react";
import type { BlockColorName } from "../../editor/blocks";
import type { TurnIntoKind } from "../../lib/tiptap/blockCommands";

/** Icons shared by the block menu, the slash menu and the selection toolbar. */
export const TURN_INTO_ICONS: Record<TurnIntoKind, ReactNode> = {
  paragraph: <Type size={16} />,
  heading1: <Heading1 size={16} />,
  heading2: <Heading2 size={16} />,
  heading3: <Heading3 size={16} />,
  bulletList: <List size={16} />,
  orderedList: <ListOrdered size={16} />,
  taskList: <ListChecks size={16} />,
  blockquote: <Quote size={16} />,
  codeBlock: <Code2 size={16} />,
  callout: <MessageSquareText size={16} />,
  toggle: <ChevronRight size={16} />,
};

export function colorLabel(color: BlockColorName): string {
  return color.charAt(0).toUpperCase() + color.slice(1);
}

/** Highlight backgrounds reuse the existing Highlight mark with a token value. */
export const highlightValue = (color: BlockColorName) => `var(--prism-color-${color}-bg)`;

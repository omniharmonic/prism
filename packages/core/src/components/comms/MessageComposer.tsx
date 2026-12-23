import "./messages.css";
import { useState, useRef, useEffect } from "react";
import { useComposerAutosize } from "./useComposerAutosize";
import { Send, Loader2 } from "lucide-react";
import { useScopedDraft } from "../../lib/drafts/useScopedDraft";
import {
  requestReceipt,
  clearRequestReceipt,
} from "../../lib/drafts/requestReceipt";

interface MessageComposerProps {
  onSend: (
    body: string,
    options: { requestId?: string },
  ) => void | Promise<void>;
  draftScope?: string | null;
  draftKey: string;
  retrySafe?: boolean;
  /** Recipient/account context participates in retry identity without changing the body draft. */
  deliveryContext?: string;
  enterToSend?: boolean;
  disabled?: boolean;
  sendDisabled?: boolean;
  placeholder?: string;
  /** Put the caret in the field when the composer appears (a composer opened by an explicit tap). */
  focusOnOpen?: boolean;
}

export function MessageComposer(props: MessageComposerProps) {
  return (
    <ScopedMessageComposer
      key={JSON.stringify([props.draftScope, props.draftKey])}
      {...props}
    />
  );
}

function ScopedMessageComposer({
  onSend,
  disabled,
  sendDisabled,
  placeholder,
  draftScope,
  draftKey,
  retrySafe,
  deliveryContext,
  enterToSend = true,
  focusOnOpen = false,
}: MessageComposerProps) {
  const draft = useScopedDraft("message", draftScope || null, draftKey);
  const { text, setText } = draft;
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const inFlight = useRef(false);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  useComposerAutosize(inputRef, text);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  // Once, on open: the tap that opened the composer is the gesture that lets a
  // phone raise its keyboard, and the field is brought above it.
  useEffect(() => {
    if (!focusOnOpen || disabled) return;
    const input = inputRef.current;
    if (!input) return;
    input.focus({ preventScroll: true });
    input.setSelectionRange(input.value.length, input.value.length);
    input.scrollIntoView({ block: "nearest" });
  }, []);

  const handleSend = async () => {
    const trimmed = text.trim();
    if (!trimmed || disabled || sendDisabled || inFlight.current) return;
    inFlight.current = true;
    setSending(true);
    setError(null);
    try {
      // Stay below the server's seven-day action-ledger retention window.
      const receipt =
        retrySafe && draftScope
          ? await requestReceipt(draftScope, draftKey, deliveryContext ? { body: trimmed, deliveryContext } : trimmed, {
              namespace: "message",
              maxAgeMs: 6 * 24 * 60 * 60 * 1000,
            })
          : undefined;
      if (!mounted.current) return;
      await onSend(trimmed, { requestId: receipt?.id });
      draft.clearIfUnchanged(text);
      if (receipt && draftScope)
        clearRequestReceipt(draftScope, draftKey, receipt.id, "message");
    } catch (error) {
      setError(
        `Sending was not confirmed. Your draft is kept here. Check the conversation before sending again.${error instanceof Error ? ` ${error.message}` : ""}`,
      );
    } finally {
      inFlight.current = false;
      setSending(false);
      if (mounted.current)
        requestAnimationFrame(() => inputRef.current?.focus());
    }
  };

  return (
    <div
      className="prism-message-composer shrink-0"
      style={{
        paddingBottom: "calc(12px + var(--workspace-bottom-inset, 0px))",
      }}
    >
      {error && (
        <p
          role="alert"
          className="text-xs mb-2"
          style={{ color: "var(--text-secondary)" }}
        >
          {error}
        </p>
      )}
      {draft.error && (
        <p
          role="status"
          className="text-xs mb-2"
          style={{ color: "var(--text-secondary)" }}
        >
          {draft.error}
        </p>
      )}
      <div className="prism-compose-surface flex items-end gap-2">
        <textarea
          ref={inputRef}
          aria-label="Message"
          value={text}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(event) => {
            if (
              event.nativeEvent.isComposing ||
              event.key !== "Enter" ||
              event.shiftKey
            )
              return;
            if (!enterToSend && !event.metaKey && !event.ctrlKey) return;
            // Touch keyboards keep Enter for line breaks; hardware users may
            // always send with Cmd/Ctrl+Enter.
            if (
              matchMedia("(pointer: coarse)").matches &&
              !event.metaKey &&
              !event.ctrlKey
            )
              return;
            event.preventDefault();
            void handleSend();
          }}
          disabled={disabled || sending}
          placeholder={placeholder || "Write a message…"}
          rows={1}
          className="flex-1 min-w-0 resize-none rounded-control px-3 py-2 text-sm"
          style={{
            color: "var(--text-primary)",
            fontSize: 16,
            maxHeight: 160,
            minHeight: 44,
          }}
        />
        <button
          type="button"
          aria-label={sending ? "Sending message" : "Send message"}
          aria-busy={sending}
          onClick={() => void handleSend()}
          disabled={disabled || sendDisabled || sending || !text.trim()}
          className="prism-send-message flex size-control items-center justify-center shrink-0"
          style={{
            background: "var(--action-bg)",
            color: "var(--action-fg)",
          }}
        >
          {sending ? (
            <Loader2 size={18} className="animate-spin" />
          ) : (
            <Send size={18} />
          )}
        </button>
      </div>
      {enterToSend && (
        <p className="prism-compose-hint">
          Enter to send · Shift+Enter for a new line
        </p>
      )}
    </div>
  );
}

import type { ButtonHTMLAttributes, ReactNode } from "react";
import { PrismMark, Spinner } from "@prism/core/shell";
import "./auth.css";

/** The page and card around every screen that comes before the workspace. With `onSubmit` the card is the form. */
export function AuthCard({ children, onSubmit, noValidate }: { children: ReactNode; onSubmit?: (event: React.FormEvent) => void; noValidate?: boolean }) {
  const inner = <><PrismMark width={40} height={42} decorative />{children}</>;
  return (
    <div role="main" className="auth-screen">
      {onSubmit
        ? <form onSubmit={onSubmit} noValidate={noValidate} className="workspace-auth-card auth-card">{inner}</form>
        : <div className="workspace-auth-card auth-card">{inner}</div>}
    </div>
  );
}

/** The one filled button of a card. While `busy` it keeps its size, shows a spinner and says what is happening. */
export function AuthSubmit({ busy, children, ...rest }: ButtonHTMLAttributes<HTMLButtonElement> & { busy?: boolean }) {
  return (
    <button type="submit" {...rest} className="auth-submit" aria-busy={busy || undefined}>
      {busy && <Spinner size={16} color="currentColor" />}
      {children}
    </button>
  );
}

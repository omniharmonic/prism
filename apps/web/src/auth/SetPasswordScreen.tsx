import { useEffect, useState } from "react";
import { fetchMe, setPassword } from "../config";
import { AuthCard, AuthSubmit } from "./AuthCard";

/**
 * Set/replace your password while signed in (owner bootstrap, or anyone who
 * wants password login). Reached at /set-password — the owner's first email-link
 * sign-in lands here. Requires an active session; otherwise points back to login.
 */
/** Where to go next: the setup checklist when the local sign-in sent us here (`?next=/setup`), else home. Nothing else is honoured. */
export function afterPasswordTarget(search: string = typeof location === "undefined" ? "" : location.search): string {
  return new URLSearchParams(search).get("next") === "/setup" ? "/setup" : "/";
}

export function SetPasswordScreen() {
  const [email, setEmail] = useState<string | null>(null);
  const [name, setName] = useState("");
  const [loading, setLoading] = useState(true);
  const [password, setPasswordValue] = useState("");
  const [confirm, setConfirm] = useState("");
  const [status, setStatus] = useState<"idle" | "working" | "error">("idle");
  const [error, setError] = useState("");

  useEffect(() => {
    (async () => {
      const me = await fetchMe();
      if (me.authenticated && me.email) {
        setEmail(me.email);
        if (me.name) setName(me.name);
      }
      setLoading(false);
    })();
  }, []);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (password !== confirm) {
      setStatus("error");
      setError("Passwords don't match.");
      return;
    }
    setStatus("working");
    setError("");
    try {
      await setPassword(password, name.trim() || undefined);
      window.location.assign(afterPasswordTarget());
    } catch (err) {
      setStatus("error");
      setError(err instanceof Error ? err.message : "Could not set your password.");
    }
  }

  return (
    <AuthCard onSubmit={submit}>
        {loading ? (
          <p role="status" className="auth-note prism-loading">Checking your sign-in…</p>
        ) : !email ? (
          <div>
            <h1>Please sign in first</h1>
            <p className="auth-lede">
              <a href="/" style={{ color: "var(--text-accent)" }}>Go to sign in</a>
            </p>
          </div>
        ) : (
          <>
            <div>
              <h1>Set a password</h1>
              <p className="auth-lede">
                for <strong>{email}</strong> — so you can log in without an email link.
              </p>
            </div>
            <label className="auth-label">
              Your name
              <input className="auth-field" value={name} onChange={(e) => setName(e.target.value)} placeholder="Your name" autoComplete="name" />
            </label>
            <label className="auth-label">
              Password (10+ characters)
              <input className="auth-field" type="password" value={password} onChange={(e) => setPasswordValue(e.target.value)} autoComplete="new-password" required />
            </label>
            <label className="auth-label">
              Confirm password
              <input className="auth-field" type="password" value={confirm} onChange={(e) => setConfirm(e.target.value)} autoComplete="new-password" required />
            </label>
            {status === "error" && <p role="alert" className="auth-error">{error}</p>}
            <AuthSubmit
              busy={status === "working"}
              disabled={status === "working" || password.length < 10}
            >
              {status === "working" ? "Saving…" : "Set password"}
            </AuthSubmit>
            <button type="button" onClick={() => window.location.assign(afterPasswordTarget())} className="auth-secondary">
              Skip for now
            </button>
          </>
        )}
    </AuthCard>
  );
}

import { useEffect, useState } from "react";
import { fetchInvite, register } from "../config";
import { AuthCard, AuthSubmit } from "./AuthCard";

/**
 * Accept-invite / create-account screen, reached via the emailed invite link
 * (/accept-invite?token=…). The email is fixed by the invite (proves the owner
 * invited *this* address); the recipient sets their name + password. On success
 * they're signed in and dropped into the app, seeing only what was shared.
 */
export function RegisterScreen({ token }: { token: string }) {
  const [email, setEmail] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [name, setName] = useState("");
  const [password, setPassword] = useState("");
  const [confirm, setConfirm] = useState("");
  const [status, setStatus] = useState<"idle" | "working" | "error">("idle");
  const [error, setError] = useState("");

  useEffect(() => {
    (async () => {
      const info = await fetchInvite(token);
      if (info.valid && info.email) {
        setEmail(info.email);
        if (info.name) setName(info.name);
      }
      setLoading(false);
    })();
  }, [token]);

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
      await register(token, name.trim(), password);
      window.location.assign("/"); // enter the app, signed in
    } catch (err) {
      setStatus("error");
      setError(err instanceof Error ? err.message : "Could not create your account.");
    }
  }

  return (
    <AuthCard onSubmit={submit}>
        {loading ? (
          <p role="status" className="auth-note prism-loading">Checking your invite…</p>
        ) : !email ? (
          <div>
            <h1>This invite isn't valid</h1>
            <p className="auth-lede">
              It may have expired or already been used. Ask for a fresh invite.
            </p>
          </div>
        ) : (
          <>
            <div>
              <h1>Create your Prism account</h1>
              <p className="auth-lede">
                for <strong>{email}</strong>
              </p>
            </div>

            <label className="auth-label">
              Your name
              <input className="auth-field" value={name} onChange={(e) => setName(e.target.value)} placeholder="Jane Doe" autoComplete="name" required />
            </label>
            <label className="auth-label">
              Password (10+ characters)
              <input className="auth-field" type="password" value={password} onChange={(e) => setPassword(e.target.value)} autoComplete="new-password" required />
            </label>
            <label className="auth-label">
              Confirm password
              <input className="auth-field" type="password" value={confirm} onChange={(e) => setConfirm(e.target.value)} autoComplete="new-password" required />
            </label>

            {status === "error" && <p role="alert" className="auth-error">{error}</p>}

            <AuthSubmit
              busy={status === "working"}
              disabled={status === "working" || !name.trim() || password.length < 10}
            >
              {status === "working" ? "Creating…" : "Create account"}
            </AuthSubmit>
          </>
        )}
    </AuthCard>
  );
}

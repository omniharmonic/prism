// First run (WP5; the Mac app too since v1): "Enter your server". The app
// ships with no server built in; the owner types the address of their Prism
// Server once. The shell checks it answers like a Prism Server, saves it, and
// from then on the page CSP and the bearer token are bound to exactly that
// origin. Changing it later
// is Settings → Account → "Sign out & change server" (iOS) or the Prism menu's
// "Server settings…" (Mac).
//
// 🔒 Nothing here talks to the typed address. While no server is set the page's
// CSP reaches no remote origin at all (origin.rs `build_csp_for(None)`), so the
// only request to an unconfirmed address is the SHELL's probe (`GET
// /health?live=1`, no credential, no redirect — auth.rs `probe_server`), and no
// token exists yet. The checks below only give a quick, readable answer for the
// obvious mistakes; the shell validates everything again and is the boundary.
import { AuthCard, AuthSubmit } from "../auth/AuthCard";
import { useState, type FormEvent } from "react";
import { isIosApp, serverSetupShell, shellError } from "./ios";

/** Where someone without a server starts. Opened by the shell, after its own confirmation. */
const GET_SERVER_URL = "https://prism.pub/download/";
/** Prism Server's address on the Mac it runs on, as `prism setup` installs it. */
const THIS_MAC = "http://localhost:8787";

/**
 * What a person types → what the shell is asked to save (it validates again).
 * An address without a scheme gets https — except this computer's own, which a
 * Prism Server answers over plain http ("localhost:8787", as `prism setup` prints it).
 */
export function normalizeServerInput(raw: string): string {
  const t = raw.trim();
  if (!t) return t;
  // "prism.example.com" → https://prism.example.com ; keep an explicit scheme.
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(t)) return t;
  return `${/^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?\/?$/i.test(t) ? "http" : "https"}://${t}`;
}

const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]"]);

/**
 * Why this address cannot be a Prism Server, or null when it may be one. The
 * same rules as the shell's `ServerOrigin::parse` (which decides): an https
 * origin — or http on this device only, for a local test server — with a host
 * name and nothing else (no sign-in details, path, query or fragment).
 */
export function serverInputProblem(raw: string): string | null {
  const text = normalizeServerInput(raw);
  if (!text) return "Enter the address of your Prism Server.";
  // A space, a control character or a backslash never belongs in an address.
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (c <= 0x20 || c === 0x7f || c === 0x5c) return "That isn’t a web address. It looks like https://prism.example.com.";
  }
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    return "That isn’t a web address. It looks like https://prism.example.com.";
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return "The address must start with https://.";
  if (!url.hostname) return "That isn’t a web address. It looks like https://prism.example.com.";
  if (url.protocol === "http:" && !LOOPBACK.has(url.hostname)) {
    return "Use the https:// address of your server. Plain http:// is only for a test server on this device.";
  }
  if (url.username || url.password) return "Enter only the server’s address — you sign in on the next screen.";
  if ((url.pathname !== "/" && url.pathname !== "") || url.search || url.hash) {
    return `Enter only the server’s address, like ${url.protocol}//${url.host}.`;
  }
  return null;
}

export function ServerSetupScreen() {
  const [value, setValue] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const setUp = serverSetupShell();
  const onMac = !isIosApp();

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (!setUp || busy) return;
    const problem = serverInputProblem(value);
    if (problem) {
      setError(problem); // nothing was asked of the shell, nothing was contacted
      return;
    }
    setBusy(true);
    setError(null);
    try {
      // The shell probes it, saves it and reloads (iOS) or restarts (Mac) itself, under this server's CSP + origin.
      await setUp(normalizeServerInput(value));
    } catch (err) {
      setError(shellError(err));
      setBusy(false);
    }
  };

  return (
    <AuthCard onSubmit={(e) => void submit(e as FormEvent)} noValidate>
        <div>
          <h1>Enter your server</h1>
          <p className="auth-lede">
            Prism connects to your own Prism Server. Type its address, then sign in.
          </p>
        </div>
        <label className="auth-label">
          Server address
          <input
            type="url"
            inputMode="url"
            autoCapitalize="off"
            autoCorrect="off"
            spellCheck={false}
            autoComplete="url"
            placeholder="https://prism.example.com"
            value={value}
            onChange={(e) => {
              setValue(e.target.value);
              if (error) setError(null);
            }}
            disabled={busy || !setUp}
            autoFocus={onMac}
            aria-invalid={error ? true : undefined}
            aria-describedby={error ? "server-setup-error" : undefined}
            className="auth-field"
          />
        </label>
        {error && (
          <p id="server-setup-error" role="alert" className="auth-error">
            {error}
          </p>
        )}
        <AuthSubmit
          busy={busy}
          disabled={busy || !setUp}
        >
          {busy ? "Checking…" : "Continue"}
        </AuthSubmit>
        {onMac && (
          <button
            type="button"
            className="auth-secondary focus-ring"
            disabled={busy || !setUp}
            onClick={() => {
              setValue(THIS_MAC);
              setError(null);
            }}
          >
            My server runs on this Mac
          </button>
        )}
        <p className="auth-note">
          Use the https:// address you open Prism with in a browser. The app talks only to this server.
        </p>
        {isIosApp() && <p className="auth-note" data-pair-hint="">
          Setting Prism up on your own computer? Choose “Pair a phone” in its setup checklist and scan the code with the Camera — no address or password to type.
        </p>}
        <p className="auth-note" data-get-server="">
          No server yet? Prism needs one, on a Mac you own.{" "}
          <a href={GET_SERVER_URL} target="_blank" rel="noreferrer">How to set one up</a>
        </p>
    </AuthCard>
  );
}

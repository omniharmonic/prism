import { AuthCard } from "./AuthCard";
import { useEffect } from "react";
import { startNativeSignIn, getHost, SESSION_ENDED_KEY } from "../transport";
import { takeSignOutNotice, takeAccountDeletedNotice } from "../config";

/** Keep native credential/network waits visible instead of a frozen boot label. */
export function NativeStartupScreen({ phase }: { phase: "credentials" | "connecting" }) {
  return <AuthCard>
    <div>
      <h1>Opening your workspace</h1>
      <p role="status" className="auth-lede">{phase === "credentials" ? "Checking your saved sign-in…" : "Connecting to your Prism server…"}</p>
      {phase === "credentials" && <p className="auth-note" style={{ marginTop: 12 }}>If your device shows a security prompt for Prism, respond there to continue.</p>}
    </div>
  </AuthCard>;
}

/**
 * Native-shell sign-in. There is no password form here: the shell runs the
 * OAuth/PKCE device flow in the system browser (docs/native-auth.md) and stores
 * the device token. The button just invokes the host hook. When the shell has
 * a token again it reloads the webview, or dispatches `prism:host-token` on
 * window — either way we re-boot so the auth gate re-checks /auth/me.
 *
 * Sign-in starts HERE and nowhere else: a 401 never starts one (native/sessionGuard.ts).
 */
const signedOutUnreached = takeSignOutNotice();
/** Read once per page load: this device just deleted its account (config.deleteAccount). */
const accountDeleted = takeAccountDeletedNotice();
/** Read once per page load: the server refused this device's token (transport.ts reloaded us
 *  here). Said plainly, because the person did not ask to be signed out. */
const sessionEnded = (() => {
  try {
    const set = sessionStorage.getItem(SESSION_ENDED_KEY) === "1";
    sessionStorage.removeItem(SESSION_ENDED_KEY);
    return set;
  } catch { return false; }
})();

export function NativeSignInScreen({ notice }: { notice?: string }) {
  useEffect(() => {
    const reboot = () => window.location.reload();
    window.addEventListener("prism:host-token", reboot);
    return () => window.removeEventListener("prism:host-token", reboot);
  }, []);

  const hasHost = !!getHost();
  return (
    <AuthCard>
        <div>
          <h1>Sign in to Prism</h1>
          <p className="auth-lede">
            {accountDeleted ? "Your account was deleted." : signedOutUnreached ? "Signed out on this device. The server could not be reached, so this session may still be listed there until it expires — sign in and check Settings → Account when you are back online." : notice ?? (sessionEnded ? "This device was signed out by the server. Sign in again to continue." : "You'll sign in with your browser, then come straight back.")}
          </p>
        </div>
        <button
          onClick={() => startNativeSignIn()}
          disabled={!hasHost}
          className="auth-submit"
        >
          Sign in
        </button>
        {!hasHost && (
          <p className="auth-note">
            This build expects to run inside the Prism app (no native host was found).
          </p>
        )}
    </AuthCard>
  );
}

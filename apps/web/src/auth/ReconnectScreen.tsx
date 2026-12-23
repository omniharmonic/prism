import { useEffect } from "react";
import { AuthCard } from "./AuthCard";

/** Do not turn a failed auth check into a false sign-out or open cached private data. */
export function ReconnectScreen() {
  useEffect(() => {
    const retry = () => window.location.reload();
    window.addEventListener("online", retry);
    return () => window.removeEventListener("online", retry);
  }, []);
  return <AuthCard>
    <div>
      <h1>Reconnect to your workspace</h1>
      <p role="status" className="auth-lede">Prism couldn't reach your server to check access. Your saved changes remain on this device. Reconnect to open your workspace.</p>
    </div>
    <button type="button" className="auth-submit" onClick={() => window.location.reload()}>Try again</button>
  </AuthCard>;
}

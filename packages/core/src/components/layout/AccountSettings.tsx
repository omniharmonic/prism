// AccountSettings — self-service account management, shown as the Settings →
// Account tab when the shell provides an AccountClient (web session; hidden on
// desktop). Manages the signed-in user's OWN display name, avatar, and password.
// The name + avatar feed collab presence so a person's cursor/comments/edits are
// identifiable. Same surface for the owner and for workspace members.
import { useCallback, useEffect, useRef, useState } from "react";
import { User, Camera, Save, KeyRound, Check, Smartphone, X, LogOut, Trash2 } from "lucide-react";
import { DeleteAccountDialog } from "./DeleteAccountDialog";
import { Button } from "../ui/Button";
import { Input } from "../ui/Input";
import { Badge } from "../ui/Badge";
import { useAccount, type AccountProfile, type SignedInDevice } from "../../data/Account";
import { AgentAccessTokens } from "./AgentAccessTokens";
import { PushSettings } from "./PushSettings";
import { ShellSettingsSlot } from "../../data/ShellSettings";

import { formatDateTime as fmtDateTime } from "../../lib/datetime/format";
import { askConfirm } from "../ui/ConfirmDialog";
/** Downscale a picked image to a small square avatar (data URL) so it stays well
 *  under the server's size cap and renders crisply at cursor/comment sizes. */
async function fileToAvatar(file: File, size = 128): Promise<string> {
  const bitmap = await createImageBitmap(file);
  const canvas = document.createElement("canvas");
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext("2d")!;
  // Cover-crop to a square.
  const scale = Math.max(size / bitmap.width, size / bitmap.height);
  const w = bitmap.width * scale;
  const h = bitmap.height * scale;
  ctx.drawImage(bitmap, (size - w) / 2, (size - h) / 2, w, h);
  return canvas.toDataURL("image/jpeg", 0.82);
}

export function AccountSettings() {
  const account = useAccount();
  const [signingOut, setSigningOut] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const deleteButton = useRef<HTMLButtonElement>(null);
  const [profile, setProfile] = useState<AccountProfile | null>(null);
  const [name, setName] = useState("");
  const [avatar, setAvatar] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const fileRef = useRef<HTMLInputElement>(null);

  const [curPw, setCurPw] = useState("");
  const [newPw, setNewPw] = useState("");
  const [pwBusy, setPwBusy] = useState(false);

  const [devices, setDevices] = useState<SignedInDevice[] | null>(null);

  const loadDevices = useCallback(async () => {
    if (!account?.listDevices) return;
    try {
      setDevices(await account.listDevices());
    } catch {
      setDevices(null); // older server without /auth/devices — hide the section
    }
  }, [account]);

  const load = useCallback(async () => {
    if (!account) return;
    void loadDevices();
    try {
      const p = await account.getProfile();
      setProfile(p);
      setName(p.name ?? "");
      setAvatar(p.avatar);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Couldn't load your account.");
    }
  }, [account]);

  useEffect(() => { void load(); }, [load]);

  const pickAvatar = useCallback(async (file: File) => {
    setError(null);
    try {
      setAvatar(await fileToAvatar(file));
    } catch {
      setError("Couldn't read that image.");
    }
  }, []);

  const saveProfile = useCallback(async () => {
    if (!account) return;
    setBusy(true);
    setError(null);
    try {
      await account.updateProfile({ name: name.trim() || undefined, avatar });
      setNotice("Profile saved.");
      await load();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Couldn't save your profile.");
    } finally {
      setBusy(false);
    }
  }, [account, name, avatar, load]);

  const changePassword = useCallback(async () => {
    if (!account) return;
    setPwBusy(true);
    setError(null);
    try {
      await account.changePassword(curPw, newPw);
      setNotice("Password changed.");
      setCurPw("");
      setNewPw("");
    } catch (e) {
      setError(e instanceof Error ? e.message : "Couldn't change your password.");
    } finally {
      setPwBusy(false);
    }
  }, [account, curPw, newPw]);

  const revokeDevice = useCallback(async (d: SignedInDevice) => {
    if (!account?.revokeDevice) return;
    if (!(await askConfirm({ title: `Sign out "${d.label ?? "this device"}"?`, body: "It will need to sign in again.", confirm: "Sign out", danger: true }))) return;
    setError(null);
    try {
      await account.revokeDevice(d.id);
      setNotice("Device signed out.");
      await loadDevices();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Couldn't revoke that device.");
    }
  }, [account, loadDevices]);

  if (!account) return null;

  const fmt = (ms: number | null) => (ms ? fmtDateTime(new Date(ms), { dateStyle: "medium", timeStyle: "short" }) : "never");

  const cardStyle = { border: "1px solid var(--glass-border)", borderRadius: "var(--radius-md)", padding: 16, marginBottom: 16, background: "var(--glass)" } as const;
  const labelStyle = { fontSize: "var(--text-caption)", fontWeight: 600, color: "var(--text-secondary)", marginBottom: 6 } as const;

  return (
    <div style={{ maxWidth: 520 }}>
      {error && <Badge variant="error">{error}</Badge>}
      {notice && (
        <div style={{ ...cardStyle, display: "flex", gap: 8, alignItems: "center", fontSize: "var(--text-sm)", color: "var(--text-primary)" }}>
          <Check size={14} /> {notice}
        </div>
      )}

      {/* Profile: avatar + name; email read-only (it's your login identity) */}
      <div style={cardStyle}>
        <div style={{ display: "flex", gap: 16, alignItems: "center" }}>
          <button
            onClick={() => fileRef.current?.click()}
            title="Change avatar"
            style={{ position: "relative", width: 64, height: 64, borderRadius: 999, border: "1px solid var(--glass-border)", overflow: "hidden", cursor: "pointer", background: "var(--glass-active)", flexShrink: 0, padding: 0 }}
          >
            {avatar ? (
              <img src={avatar} alt="avatar" style={{ width: "100%", height: "100%", objectFit: "cover" }} />
            ) : (
              <User size={26} style={{ color: "var(--text-muted)" }} />
            )}
            <span style={{ position: "absolute", right: 0, bottom: 0, background: "var(--action-bg, var(--color-accent))", color: "var(--action-fg, #fff)", borderRadius: 999, padding: 3, display: "inline-flex" }}>
              <Camera size={11} />
            </span>
          </button>
          <input
            ref={fileRef}
            type="file"
            accept="image/*"
            style={{ display: "none" }}
            onChange={(e) => { const f = e.target.files?.[0]; if (f) void pickAvatar(f); e.target.value = ""; }}
          />
          <div style={{ flex: 1, minWidth: 0 }}>
            <div style={labelStyle}>Display name</div>
            <Input placeholder="Your name" value={name} onChange={(e) => setName(e.target.value)} style={{ width: "100%" }} />
            <div style={{ fontSize: "var(--text-caption)", color: "var(--text-muted)", marginTop: 6 }}>
              {profile?.email} <span>· your login (can't be changed here)</span>
            </div>
          </div>
        </div>
        <div style={{ display: "flex", gap: 8, marginTop: 14 }}>
          <Button onClick={() => void saveProfile()} disabled={busy}><Save size={14} /> Save profile</Button>
          {avatar && <Button variant="ghost" onClick={() => setAvatar(null)} disabled={busy}>Remove photo</Button>}
        </div>
        <p style={{ fontSize: "var(--text-caption)", color: "var(--text-muted)", margin: "10px 0 0" }}>
          Your name and photo identify your cursor, comments, and suggested edits to collaborators.
        </p>
      </div>

      {/* Password */}
      <div style={cardStyle}>
        <div style={{ display: "flex", alignItems: "center", gap: 8, marginBottom: 10 }}>
          <KeyRound size={14} />
          <div style={labelStyle}>{profile?.hasPassword ? "Change password" : "Set a password"}</div>
        </div>
        {profile?.hasPassword && (
          <Input type="password" placeholder="Current password" value={curPw} onChange={(e) => setCurPw(e.target.value)} style={{ width: "100%", marginBottom: 8 }} />
        )}
        <Input type="password" placeholder="New password" value={newPw} onChange={(e) => setNewPw(e.target.value)} style={{ width: "100%", marginBottom: 10 }} />
        <Button onClick={() => void changePassword()} disabled={pwBusy || !newPw || (!!profile?.hasPassword && !curPw)}>
          <KeyRound size={14} /> {profile?.hasPassword ? "Change password" : "Set password"}
        </Button>
      </div>

      {/* Signed-in devices: native Prism apps holding a device token */}
      {devices && (
        <div style={cardStyle}>
          <div style={{ display: "flex", alignItems: "center", gap: 8, marginBottom: 10 }}>
            <Smartphone size={14} />
            <div style={labelStyle}>Signed-in devices</div>
          </div>
          {devices.length === 0 ? (
            <p style={{ fontSize: "var(--text-sm)", color: "var(--text-muted)", margin: 0 }}>
              No Prism apps are signed in to this account.
            </p>
          ) : (
            <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
              {devices.map((d) => (
                <div key={d.id} style={{ display: "flex", alignItems: "center", gap: 10, padding: "8px 10px", border: "1px solid var(--glass-border)", borderRadius: "var(--radius-md)" }}>
                  <div style={{ flex: 1, minWidth: 0 }}>
                    <div style={{ fontSize: "var(--text-sm)", color: "var(--text-primary)", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                      {d.label ?? "Prism app"}
                      {d.current && <span style={{ fontSize: "var(--text-xs)", color: "var(--text-muted)", marginLeft: 6 }}>(this device)</span>}
                    </div>
                    <div style={{ fontSize: "var(--text-caption)", color: "var(--text-muted)" }}>
                      Last seen {fmt(d.lastSeenAt)} · signed in {fmt(d.createdAt)}
                    </div>
                  </div>
                  {/* One door: only a signed-in DEVICE may revoke devices (a browser session can't). */}
                  {devices.some((x) => x.current) && (
                    <Button variant="ghost" onClick={() => void revokeDevice(d)} title="Sign this device out">
                      <X size={14} /> Revoke
                    </Button>
                  )}
                </div>
              ))}
            </div>
          )}
          <p style={{ fontSize: "var(--text-caption)", color: "var(--text-muted)", margin: "10px 0 0" }}>
            Each app signs in through your browser and gets its own key. Revoking signs that device out immediately.
            {!devices.some((x) => x.current) && devices.length > 0 && " Devices can be revoked only from the Omni or Prism app on a signed-in device, not from a browser session — to sign this browser out, use Sign out."}
          </p>
        </div>
      )}

      {/* Native shell section (WP5: the iOS app's lock + server) */}
      <ShellSettingsSlot />

      {/* Agent-finished push notifications (WP3.3; web owner only) */}
      <PushSettings />

      {/* Agent access tokens: Prism MCP PATs (WP6.1) */}
      <AgentAccessTokens />

      {/* Sign out of this browser / app (wave 3) */}
      {account.signOut && (
        <div style={cardStyle}>
          <div style={{ display: "flex", alignItems: "center", gap: 8, marginBottom: 6 }}>
            <LogOut size={14} />
            <div style={labelStyle}>Sign out</div>
          </div>
          <p style={{ fontSize: "var(--text-sm)", color: "var(--text-muted)", margin: "0 0 10px" }}>
            Ends your session on this device and removes the pages saved here for offline use.
          </p>
          <Button variant="ghost" onClick={() => { setSigningOut(true); void account.signOut!().finally(() => setSigningOut(false)); }} disabled={signingOut}>
            <LogOut size={14} /> {signingOut ? "Signing out…" : "Sign out"}
          </Button>
        </div>
      )}

      {/* Delete account (App Store 5.1.1(v); docs/account-deletion.md) — the danger zone, last. */}
      {account.deleteAccount && profile && (
        <section aria-labelledby="account-delete-heading" data-testid="account-delete" style={{ ...cardStyle, borderColor: "var(--color-danger, #c0392b)" }}>
          <div style={{ display: "flex", alignItems: "center", gap: 8, marginBottom: 6 }}>
            <Trash2 size={14} />
            <h3 id="account-delete-heading" style={{ ...labelStyle, margin: 0 }}>Delete account</h3>
          </div>
          {profile.isServerOwner ? (
            <p style={{ fontSize: "var(--text-sm)", color: "var(--text-muted)", margin: 0 }}>
              This is the server owner's account{profile.serverName ? ` for ${profile.serverName}` : ""}. It can't be deleted from here, because the server would be left without its owner — the account goes when you remove the server.
            </p>
          ) : (
            <>
              <p style={{ fontSize: "var(--text-sm)", color: "var(--text-muted)", margin: "0 0 10px" }}>
                Permanently deletes your account{profile.serverName ? ` on ${profile.serverName}` : ""} and signs you out everywhere. Your private pages go to the server owner's Trash.
              </p>
              <Button ref={deleteButton} variant="ghost" onClick={() => setDeleting(true)} style={{ color: "var(--color-danger, #c0392b)" }}>
                <Trash2 size={14} /> Delete account…
              </Button>
            </>
          )}
        </section>
      )}
      {deleting && account.deleteAccount && profile && (
        <DeleteAccountDialog
          email={profile.email}
          serverName={profile.serverName ?? "this server"}
          hasPassword={profile.hasPassword}
          onDelete={(input) => account.deleteAccount!(input)}
          onCancel={() => setDeleting(false)}
          returnFocus={() => deleteButton.current}
        />
      )}
    </div>
  );
}

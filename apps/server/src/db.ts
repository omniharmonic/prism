/**
 * SQLite store for identity + access control (sessions, users, magic-link
 * tokens, and grants). Lives on the home server next to the vault; holds no
 * vault data, only who-can-do-what.
 */
import Database from "better-sqlite3";
import { notifyAccessChanged } from "./access-events";
import { createHash, randomUUID } from "node:crypto";
import { chmodSync } from "node:fs";
import { config, vaultRegistry, type VaultEntry } from "./config";
import { isCap, levelForCaps, type Cap, type Level } from "./permissions";
import { searchTextOf } from "./comms/search-text";

export const db = new Database(config.dbPath);
db.pragma("journal_mode = WAL");

// This db holds added-vault TOKENS (plus sessions + grants). SQLite creates the
// file world-readable by default; tighten it and its WAL/SHM siblings to 0600.
// Best-effort (skips the in-memory test db; siblings may not exist yet).
if (config.dbPath !== ":memory:" && !config.dbPath.startsWith(":")) {
  for (const p of [config.dbPath, `${config.dbPath}-wal`, `${config.dbPath}-shm`]) {
    try {
      chmodSync(p, 0o600);
    } catch {
      /* sibling absent or not ours — best effort */
    }
  }
}

db.exec(`
  CREATE TABLE IF NOT EXISTS canvas_relation_vaults (vault_id TEXT PRIMARY KEY, identity TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS canvas_assertions (
    vault_id TEXT NOT NULL, canvas_id TEXT NOT NULL, arrow_id TEXT NOT NULL,
    source_id TEXT NOT NULL, target_id TEXT NOT NULL, relationship TEXT NOT NULL,
    PRIMARY KEY(vault_id,canvas_id,arrow_id)
  );
  CREATE INDEX IF NOT EXISTS canvas_assertions_edge ON canvas_assertions(vault_id,source_id,target_id,relationship);
  CREATE TABLE IF NOT EXISTS canvas_relations (
    vault_id TEXT NOT NULL, source_id TEXT NOT NULL, target_id TEXT NOT NULL, relationship TEXT NOT NULL,
    owned INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY(vault_id,source_id,target_id,relationship)
  );
  CREATE TABLE IF NOT EXISTS canvas_relation_sources (
    vault_id TEXT NOT NULL, source_id TEXT NOT NULL, updated_at TEXT,
    PRIMARY KEY(vault_id,source_id)
  );
  CREATE TABLE IF NOT EXISTS canvas_relation_jobs (
    vault_id TEXT NOT NULL, canvas_id TEXT NOT NULL, source_id TEXT NOT NULL,
    PRIMARY KEY(vault_id,canvas_id,source_id)
  );
  CREATE TABLE IF NOT EXISTS canvas_relation_receipts (
    vault_id TEXT NOT NULL, canvas_id TEXT NOT NULL, fingerprint TEXT NOT NULL, retained INTEGER NOT NULL,
    PRIMARY KEY(vault_id,canvas_id)
  );
  CREATE TABLE IF NOT EXISTS users (
    email      TEXT PRIMARY KEY,
    name       TEXT,
    created_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS sessions (
    id         TEXT PRIMARY KEY,
    email      TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS magic_links (
    token_hash TEXT PRIMARY KEY,
    email      TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL,
    used_at    INTEGER
  );
  CREATE TABLE IF NOT EXISTS grants (
    id            TEXT PRIMARY KEY,
    subject_type  TEXT NOT NULL,   -- 'user' | 'link' | 'anyone' | 'peer'
    subject       TEXT NOT NULL,   -- email | capability id | '*' | peer pubkey
    resource_type TEXT NOT NULL,   -- 'note' | 'tag' | 'space'
    resource      TEXT NOT NULL,   -- note id | tag name | space id
    level         TEXT NOT NULL,   -- Level
    created_by    TEXT,
    created_at    INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS grants_subject  ON grants(subject_type, subject);
  CREATE INDEX IF NOT EXISTS grants_resource ON grants(resource_type, resource);
  CREATE TABLE IF NOT EXISTS capabilities (
    id            TEXT PRIMARY KEY,   -- capability id (also the grant subject)
    resource_type TEXT NOT NULL,
    resource      TEXT NOT NULL,
    level         TEXT NOT NULL,
    label         TEXT,
    expires_at    INTEGER NOT NULL,
    created_at    INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS capabilities_resource ON capabilities(resource_type, resource);
  CREATE TABLE IF NOT EXISTS collab_docs (
    vault_id          TEXT NOT NULL DEFAULT 'primary',  -- the tenant; a note id is only unique WITHIN a vault
    name              TEXT NOT NULL,      -- note id
    state             BLOB NOT NULL,      -- Yjs encoded state (CRDT continuity)
    source_updated_at INTEGER,            -- Parachute updatedAt at last store (external-edit detection)
    updated_at        INTEGER NOT NULL,
    PRIMARY KEY (vault_id, name)
  );
  -- Live documents whose latest state is in collab_docs but NOT yet in the vault
  -- (a store that could not render or write). The Yjs state is safe; this row is
  -- the reminder to write the note later (collab.ts retries; cleared on success).
  CREATE TABLE IF NOT EXISTS collab_unsaved (
    vault_id TEXT NOT NULL DEFAULT 'primary',
    name     TEXT NOT NULL,      -- note id
    doc_name TEXT NOT NULL,      -- the collab document name it is served under
    since    INTEGER NOT NULL,
    PRIMARY KEY (vault_id, name)
  );
  CREATE TABLE IF NOT EXISTS invites (
    token_hash  TEXT PRIMARY KEY,
    email       TEXT NOT NULL,
    name        TEXT,
    created_by  TEXT,
    created_at  INTEGER NOT NULL,
    expires_at  INTEGER NOT NULL,
    accepted_at INTEGER
  );
  CREATE INDEX IF NOT EXISTS invites_email ON invites(email);

  -- ── Publishing (Horizon B) ─────────────────────────────────────────────
  -- A publication is the CONFIG for a public read-only site (slug, template,
  -- optional password). ACCESS is a separate 'anyone' grant in the grants
  -- table — config and authorization stay decoupled (effectiveLevel is still
  -- the only guard). Publish = insert this row + an anyone grant in one txn.
  CREATE TABLE IF NOT EXISTS publications (
    id            TEXT PRIMARY KEY,   -- slug (also the public URL segment)
    resource_type TEXT NOT NULL,      -- 'tag' | 'path' ('note' reserved)
    resource      TEXT NOT NULL,      -- tag name OR normalized path prefix
    template      TEXT NOT NULL,      -- 'wiki' (template registry key)
    title         TEXT,
    home_note_id  TEXT,               -- landing note; null → derive at read time
    excluded_note_ids TEXT,           -- JSON string[] of note ids to DROP from the set; null → []
    password_hash TEXT,               -- scrypt (auth/password.ts); null → open
    theme         TEXT,               -- JSON blob
    expires_at    INTEGER,            -- null → no expiry
    created_by    TEXT,
    created_at    INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS publications_resource ON publications(resource_type, resource);
  CREATE TABLE IF NOT EXISTS publication_presentations (
    slug TEXT PRIMARY KEY, live_revision INTEGER NOT NULL, live_json TEXT NOT NULL,
    draft_revision INTEGER NOT NULL DEFAULT 0, draft_json TEXT, draft_base_revision INTEGER
  );
  CREATE TABLE IF NOT EXISTS publication_presentation_history (
    slug TEXT NOT NULL, revision INTEGER NOT NULL, presentation_json TEXT NOT NULL,
    created_at INTEGER NOT NULL, created_by TEXT,
    PRIMARY KEY(slug,revision)
  );


  -- ── Parachute-to-Parachute collaboration (Horizon C) ───────────────────
  -- A paired peer hub, identified by its Ed25519 public key (base64url). We
  -- store only the PUBLIC key; no vault token ever crosses the boundary.
  CREATE TABLE IF NOT EXISTS peers (
    pubkey     TEXT PRIMARY KEY,   -- Ed25519 public key, base64url
    email      TEXT,
    label      TEXT,
    created_at INTEGER NOT NULL,
    paired_at  INTEGER,            -- when the handshake completed; null = pending
    collab_url TEXT                -- peer hub's /collab WS URL (for FederationManager.syncSpaces)
  );
  -- One-time pairing codes (invite.ts analog: single-use, hashed, TTL'd).
  CREATE TABLE IF NOT EXISTS peer_pairings (
    code_hash  TEXT PRIMARY KEY,
    label      TEXT,
    created_by TEXT,
    created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL,
    used_at    INTEGER
  );
  -- A shared space: a named, bidirectionally-synced collection scoped by
  -- tags/path. Peer membership is a grant (subject_type='peer', resource_type
  -- ='space', resource=space id).
  CREATE TABLE IF NOT EXISTS spaces (
    id                 TEXT PRIMARY KEY,
    title              TEXT,
    scope_include_tags TEXT,   -- JSON string[] (any-of)
    scope_exclude_tags TEXT,   -- JSON string[]
    path_prefix        TEXT,
    created_by         TEXT,
    created_at         INTEGER NOT NULL
  );
  -- Bidirectional note-identity map. space_note_key is a content-independent
  -- UUID minted when a note first enters a space; it is the Yjs documentName
  -- for federation so both hubs address the same CRDT despite differing local
  -- ids. kind is PINNED at join (mismatched inbound updates are rejected).
  CREATE TABLE IF NOT EXISTS federated_notes (
    space_note_key    TEXT PRIMARY KEY,
    space_id          TEXT NOT NULL,
    local_id          TEXT NOT NULL,   -- this hub's note id
    kind              TEXT NOT NULL,   -- document|code|spreadsheet|canvas
    peer_synced_at    INTEGER,
    source_updated_at INTEGER,         -- Parachute updatedAt high-water mark
    created_at        INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS federated_notes_space ON federated_notes(space_id);
  CREATE INDEX IF NOT EXISTS federated_notes_local ON federated_notes(local_id);
  -- Durable outbound buffer: Yjs updates queued while a peer WS is down, flushed
  -- on reconnect (Yjs is idempotent under replay).
  CREATE TABLE IF NOT EXISTS federation_outbox (
    id             INTEGER PRIMARY KEY AUTOINCREMENT,
    space_note_key TEXT NOT NULL,
    peer_pubkey    TEXT NOT NULL,
    update_blob    BLOB NOT NULL,
    queued_at      INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS federation_outbox_peer ON federation_outbox(peer_pubkey);

  -- Peer-edit audit (Phase 4.3): a row per inbound edit a federated PEER applied
  -- to one of our shared docs, so the owner can review who edited what and when.
  CREATE TABLE IF NOT EXISTS peer_edits (
    id             INTEGER PRIMARY KEY AUTOINCREMENT,
    space_note_key TEXT NOT NULL,
    local_id       TEXT NOT NULL,
    peer_pubkey    TEXT NOT NULL,
    edited_at      INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS peer_edits_time ON peer_edits(edited_at DESC);

  -- Durable pending suggestions (Horizon C, suggest-level). A suggest-level peer
  -- (or capability) does NOT merge into the live doc; its proposed change lands
  -- here for the owner to accept/reject, and MUST survive a server restart (the
  -- live collab path keeps suggestions only in memory). note_id is this hub's
  -- local note; space_note_key records the federation origin when applicable.
  CREATE TABLE IF NOT EXISTS pending_suggestions (
    id             TEXT PRIMARY KEY,
    space_note_key TEXT,
    note_id        TEXT NOT NULL,
    author         TEXT,            -- peer pubkey | email | capability id
    author_kind    TEXT,            -- 'peer' | 'user' | 'link'
    summary        TEXT,            -- short human description
    payload        TEXT NOT NULL,   -- the proposed change (Yjs update b64, or text/html)
    status         TEXT NOT NULL,   -- 'pending' | 'accepted' | 'rejected'
    created_at     INTEGER NOT NULL,
    resolved_at    INTEGER
  );
  CREATE INDEX IF NOT EXISTS pending_suggestions_note   ON pending_suggestions(note_id);
  CREATE INDEX IF NOT EXISTS pending_suggestions_status ON pending_suggestions(status);

  -- Inbound federation mirror requests (Horizon C). A paired PEER asks this hub to
  -- mirror a shared space's notes (so both hubs hold the same space_note_keys). A
  -- peer must NOT silently write into our vault, so the request lands here for the
  -- OWNER to accept/reject — accepting creates the local space + peer grant +
  -- placeholder notes + federated_notes rows. One pending row per (peer, space).
  CREATE TABLE IF NOT EXISTS federation_mirror_requests (
    id          TEXT PRIMARY KEY,
    peer_pubkey TEXT NOT NULL,
    space_id    TEXT NOT NULL,    -- the shared space id (same UUID on both hubs)
    space_title TEXT,
    payload     TEXT NOT NULL,    -- JSON [{ spaceNoteKey, kind, title? }]
    status      TEXT NOT NULL,    -- 'pending' | 'accepted' | 'rejected'
    created_at  INTEGER NOT NULL,
    resolved_at INTEGER
  );
  CREATE INDEX IF NOT EXISTS federation_mirror_status ON federation_mirror_requests(status);
  CREATE INDEX IF NOT EXISTS federation_mirror_peer   ON federation_mirror_requests(peer_pubkey, space_id);

  -- Owner-mutable runtime settings (kv). Currently: federation_enabled, so the
  -- owner can toggle the federation bridge from the UI without a restart. Each
  -- key falls back to its config/env default when unset.
  CREATE TABLE IF NOT EXISTS settings (
    key   TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );

  -- Owner-added vaults (multi-vault: in-app create/link). The ENV-configured
  -- vaults live in config.ts (PRISM_VAULTS / PARACHUTE_*); these rows are the
  -- vaults added at runtime from the UI. Their TOKEN lives here, server-side
  -- ONLY — it is never returned to a client (GET /api/vaults omits token+url).
  CREATE TABLE IF NOT EXISTS prism_vaults (
    id         TEXT PRIMARY KEY,
    label      TEXT NOT NULL,
    url        TEXT NOT NULL,
    vault      TEXT NOT NULL,
    token      TEXT NOT NULL,
    created_at INTEGER NOT NULL
  );

  -- ── Workspaces: a workspace groups one or more VAULTS + members + a subdomain
  -- (the "one server, many workspaces" model). One Node server hosts N of these;
  -- the public/serving path resolves the active workspace by Host header, and the
  -- owner admin UI selects one to manage. Backward-compatible: every vault not
  -- explicitly assigned belongs to the 'default' workspace, so a single-workspace
  -- deploy is unchanged. Membership/grants stay per-VAULT (a workspace's access is
  -- the union over its vaults).
  CREATE TABLE IF NOT EXISTS workspaces (
    id         TEXT PRIMARY KEY,
    name       TEXT NOT NULL,
    hostname   TEXT,                    -- subdomain that routes here (nullable until set)
    created_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS vault_workspaces (
    vault_id     TEXT PRIMARY KEY,      -- each vault belongs to exactly ONE workspace
    workspace_id TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS vault_workspaces_ws ON vault_workspaces(workspace_id);

  -- ── Multi-tenancy: per-vault workspace membership (Phase 1) ──────────────
  -- A "tenant" = a vault; membership names WHO belongs to a vault and at what
  -- workspace ROLE (owner/admin/member/guest — see roles.ts). This is the source
  -- of truth for workspaceRole(email, vaultId); it sits ABOVE the per-note grants
  -- table and reconciles with the hub's own user_vaults (the token-authority
  -- layer). The env OWNER_EMAIL is owner of 'primary' even with no row (bootstrap).
  CREATE TABLE IF NOT EXISTS memberships (
    vault_id   TEXT NOT NULL,
    email      TEXT NOT NULL,
    role       TEXT NOT NULL,          -- 'owner' | 'admin' | 'member' | 'guest'
    created_by TEXT,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (vault_id, email)
  );
  CREATE INDEX IF NOT EXISTS memberships_email ON memberships(email);

  -- ── Per-tenant integration secrets (Phase 3 server-first runtime) ────────
  -- Encrypted-at-rest credentials (Matrix/Notion/Fathom/… tokens) keyed by
  -- (vault, owner, kind). This is the multi-tenant gate: a server-side ingester
  -- or agent run reads the secret for the tenant it's acting on, never another's.
  -- ciphertext = AES-256-GCM(secret)||authTag; the master key (SECRETS_KEY) lives
  -- in the environment, NEVER in this db. See src/secrets.ts.
  CREATE TABLE IF NOT EXISTS tenant_secrets (
    vault_id    TEXT NOT NULL,
    owner_email TEXT NOT NULL,
    kind        TEXT NOT NULL,
    ciphertext  BLOB NOT NULL,
    iv          BLOB NOT NULL,
    created_at  INTEGER NOT NULL,
    PRIMARY KEY (vault_id, owner_email, kind)
  );

  -- ── Member-minted MCP tokens (audit registry) ────────────────────────────
  -- One row per hub JWT a vault member minted for their agent's MCP access
  -- (routes/mcp.ts). The TOKEN ITSELF IS NEVER STORED — only its jti (for
  -- revocation via the hub) and enough context to list "who has standing
  -- agent access to which vault". revoked_at is our local mark; the hub's
  -- revocation list is the enforcement point (~60s propagation).
  CREATE TABLE IF NOT EXISTS mcp_tokens (
    jti        TEXT PRIMARY KEY,
    vault_id   TEXT NOT NULL,      -- registry vault id
    email      TEXT NOT NULL,      -- the member who minted it
    scope      TEXT NOT NULL,      -- e.g. vault:river-valley-commons:write
    label      TEXT,
    expires_at INTEGER NOT NULL,
    created_at INTEGER NOT NULL,
    revoked_at INTEGER
  );
  CREATE INDEX IF NOT EXISTS mcp_tokens_vault ON mcp_tokens(vault_id);
  -- Audit of owner-run revocations of legacy member tokens (WP6.5,
  -- routes/mcp.ts). Never token material: jti + who + outcome only.
  CREATE TABLE IF NOT EXISTS mcp_token_revocations (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    ts         INTEGER NOT NULL,
    actor      TEXT NOT NULL,      -- the owner who ran it
    jti        TEXT NOT NULL,
    email      TEXT NOT NULL,      -- the token's minter
    vault_id   TEXT NOT NULL,
    outcome    TEXT NOT NULL,      -- revoked | failed
    notified   INTEGER NOT NULL DEFAULT 0,
    error      TEXT
  );

  -- ── Governance signature ledger (WP0.3, governance-integrity.ts) ─────────
  -- The CURRENT gov_sig of every governance note the server wrote, per vault.
  -- A signature alone proves "the server wrote this state once"; the ledger
  -- makes it "…and it is the latest state". With GOVERNANCE_SIGNING_SECRET set a
  -- note is trusted only if its sig verifies AND equals this row's sig — so a
  -- vault-history restore of an older signed state, or a deleted note recreated
  -- with its old id + sig, is rejected. sig NULL = tombstone (deleted through
  -- governance). No row = untrusted (no trust-on-first-use). Populated by the
  -- service's signed writers and by scripts/governance-sign-existing.ts.
  CREATE TABLE IF NOT EXISTS governance_sig_ledger (
    vault_id   TEXT NOT NULL,
    note_id    TEXT NOT NULL,
    sig        TEXT,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (vault_id, note_id)
  );

  -- ── Vault mirrors (single-server vault-to-vault folder sync) ─────────────
  -- A mirror converges one path prefix (folder) of a source vault onto a prefix
  -- in a destination vault ON THIS SERVER — one-way, source-wins, folder
  -- structure preserved (paths rebased). This is the intra-server sibling of
  -- federation spaces: no peer, no CRDT transport, just the worker diffing two
  -- prefixes through the per-vault clients. See src/worker/vault-mirror.ts.
  CREATE TABLE IF NOT EXISTS vault_mirrors (
    id          TEXT PRIMARY KEY,
    src_vault   TEXT NOT NULL,      -- registry vault id
    src_prefix  TEXT NOT NULL,      -- normalized path prefix (paths.ts)
    dest_vault  TEXT NOT NULL,
    dest_prefix TEXT NOT NULL,
    enabled     INTEGER NOT NULL DEFAULT 1,
    delete_mode TEXT NOT NULL DEFAULT 'archive',  -- 'archive' | 'delete' | 'keep'
    created_by  TEXT,
    created_at  INTEGER NOT NULL,
    last_run_at INTEGER,
    last_result TEXT               -- JSON MirrorRunResult of the last run
  );

  -- ── Device tokens (WP2.1, auth/device.ts — native sign-in) ───────────────
  -- A revocable per-device bearer credential for native clients (Tauri laptop /
  -- iPhone). ONLY the SHA-256 of the secret is stored. It resolves to the same
  -- user actor a session for \`email\` would (identity, not a vault binding — the
  -- vault comes from X-Prism-Vault exactly as for a session). Sliding expiry:
  -- every (throttled) use pushes expires_at out, capped at max_expires_at.
  CREATE TABLE IF NOT EXISTS device_tokens (
    id             TEXT PRIMARY KEY,           -- dev_<random>, safe to show/list
    token_hash     TEXT NOT NULL UNIQUE,       -- sha256(pd_...) hex
    email          TEXT NOT NULL,
    label          TEXT,
    client_id      TEXT NOT NULL,
    created_at     INTEGER NOT NULL,
    last_seen_at   INTEGER,
    expires_at     INTEGER NOT NULL,           -- sliding (idle) expiry
    max_expires_at INTEGER NOT NULL,           -- absolute cap
    revoked_at     INTEGER
  );
  CREATE INDEX IF NOT EXISTS device_tokens_email ON device_tokens(email);
  -- One door (review C1): per account, whether it EVER had a device and until when one was
  -- last live, so "no live device right now" cannot by itself reopen first-device sign-in.
  CREATE TABLE IF NOT EXISTS device_account_history (
    email            TEXT PRIMARY KEY,
    first_device_at  INTEGER NOT NULL,
    last_live_until  INTEGER NOT NULL,
    last_end_via     TEXT
  );

  -- Short-lived, single-use authorization codes (PKCE S256 only).
  CREATE TABLE IF NOT EXISTS device_auth_codes (
    code_hash      TEXT PRIMARY KEY,
    email          TEXT NOT NULL,
    client_id      TEXT NOT NULL,
    code_challenge TEXT NOT NULL,
    redirect_uri   TEXT NOT NULL,
    label          TEXT,
    created_at     INTEGER NOT NULL,
    expires_at     INTEGER NOT NULL,
    used_at        INTEGER,
    device_id      TEXT                        -- set on redemption (replay → revoke)
  );

  -- A pending /auth/device/authorize request, held server-side while the user
  -- signs in, so the params survive the login bounce without ever travelling
  -- through a client-controlled redirect. Referenced by an httpOnly cookie.
  -- ── Durable agent sessions (Arch v2 WP3.1, agent-sessions.ts) ────────────
  -- A multi-turn \`claude\` conversation: the server uuid is ALSO the CLI session
  -- id (--session-id on turn 1, --resume after). Scoped to (vault_id, owner_email).
  CREATE TABLE IF NOT EXISTS agent_sessions (
    id                 TEXT PRIMARY KEY,
    vault_id           TEXT NOT NULL,
    owner_email        TEXT NOT NULL,
    title              TEXT,
    profile            TEXT NOT NULL DEFAULT 'vault-rw',   -- vault-ro | vault-rw | prism-ro | prism-rw
    note_id            TEXT,                               -- open note (context on turn 1 only)
    cli_session_id     TEXT,                               -- from system/init (== id)
    status             TEXT NOT NULL DEFAULT 'idle',       -- idle | running | archived
    transcript_note_id TEXT,
    cost_usd           REAL NOT NULL DEFAULT 0,            -- CLI's cumulative session cost
    event_seq          INTEGER NOT NULL DEFAULT 0,         -- last assigned agent_events.seq (monotonic even after pruning)
    created_at         INTEGER NOT NULL,
    updated_at         INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS agent_sessions_owner ON agent_sessions(vault_id, owner_email, updated_at);
  CREATE TABLE IF NOT EXISTS agent_turns (
    id         TEXT PRIMARY KEY,
    session_id TEXT NOT NULL REFERENCES agent_sessions(id),
    prompt     TEXT NOT NULL,
    note_id    TEXT,
    status     TEXT NOT NULL,          -- queued|running|done|error|cancelled|interrupted
    pid        INTEGER,
    exit_code  INTEGER,
    error      TEXT,
    cost_usd   REAL,
    started_at INTEGER,
    ended_at   INTEGER
  );
  CREATE INDEX IF NOT EXISTS agent_turns_session ON agent_turns(session_id, started_at);
  CREATE TABLE IF NOT EXISTS agent_followups (
    id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL REFERENCES agent_sessions(id),
    request_id TEXT NOT NULL,
    request_hash TEXT NOT NULL,
    payload TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'waiting',
    version INTEGER NOT NULL DEFAULT 1,
    policy_version INTEGER NOT NULL,
    permission_mode TEXT NOT NULL,
    allow_after_failure INTEGER NOT NULL DEFAULT 0,
    turn_id TEXT,
    error TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    UNIQUE(session_id, request_id)
  );
  CREATE INDEX IF NOT EXISTS agent_followups_session ON agent_followups(session_id, status, created_at);
  -- Per-turn spend ledger (WP3.4 daily budget). Separate from agent_turns because
  -- archiving a session deletes its turn rows — the day's spend must survive that.
  CREATE TABLE IF NOT EXISTS agent_cost_log (
    turn_id     TEXT PRIMARY KEY,
    owner_email TEXT NOT NULL,
    cost_usd    REAL NOT NULL,
    at          INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS agent_cost_log_owner ON agent_cost_log(owner_email, at);
  -- Web Push subscriptions (Arch v2 WP3.3, push.ts). One row per browser
  -- endpoint; owner-only. The payload sent to them carries ids only.
  CREATE TABLE IF NOT EXISTS push_subscriptions (
    endpoint   TEXT PRIMARY KEY,
    email      TEXT NOT NULL,
    p256dh     TEXT NOT NULL,
    auth       TEXT NOT NULL,
    user_agent TEXT,
    created_at INTEGER NOT NULL,
    last_ok_at INTEGER,
    failures   INTEGER NOT NULL DEFAULT 0
  );
  CREATE INDEX IF NOT EXISTS push_subscriptions_email ON push_subscriptions(email);
  -- APNs device tokens (WP5 iOS push, apns.ts). ONE row per native device: the
  -- row is bound to the pd_ device credential that registered it and is deleted
  -- when that device is revoked / signs out (auth/device.ts revokeDevice). The
  -- token is a routing address, not a credential, but is still never logged
  -- (only a sha256 prefix). Sends also join device_tokens, so a row whose device
  -- is revoked/expired is never delivered to even if a delete was missed.
  CREATE TABLE IF NOT EXISTS apns_tokens (
    device_id    TEXT PRIMARY KEY REFERENCES device_tokens(id) ON DELETE CASCADE,
    token        TEXT NOT NULL,              -- lowercase hex
    environment  TEXT NOT NULL CHECK (environment IN ('sandbox', 'production')),
    owner_email  TEXT NOT NULL,
    vault_id     TEXT NOT NULL,
    created_at   INTEGER NOT NULL,
    last_seen_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS apns_tokens_owner ON apns_tokens(owner_email);
  CREATE INDEX IF NOT EXISTS apns_tokens_token ON apns_tokens(token);
  -- Live actions audit (Arch v2 WP1.5, actions/store.ts). One row per action
  -- attempt that passed the server-owner gate. NEVER a message body, subject or
  -- plain recipient address: targets are ids (note/room/event/calendar ids) and
  -- short SHA-256 hashes. error is scrubbed + capped.
  CREATE TABLE IF NOT EXISTS action_audit (
    id              INTEGER PRIMARY KEY AUTOINCREMENT,
    ts              INTEGER NOT NULL,
    actor_email     TEXT NOT NULL,
    via             TEXT NOT NULL,      -- session | device | local-token | mcp
    origin          TEXT NOT NULL,      -- human | agent
    action          TEXT NOT NULL,      -- e.g. email.send, matrix.react
    vault_id        TEXT NOT NULL,
    target          TEXT NOT NULL,      -- JSON: ids + hashes only
    idempotency_key TEXT,
    status          TEXT NOT NULL,      -- ok | failed | refused | replayed
    error           TEXT
  );
  CREATE INDEX IF NOT EXISTS action_audit_ts ON action_audit(ts);
  -- Idempotency ledger: (actor, key) → the first outcome, replayed on retry so a
  -- retried request never sends twice. request_hash binds the key to one body.
  CREATE TABLE IF NOT EXISTS action_idempotency (
    actor_email  TEXT NOT NULL,
    key          TEXT NOT NULL,
    action       TEXT NOT NULL,
    request_hash TEXT NOT NULL,
    state        TEXT NOT NULL,         -- pending | done
    http_status  INTEGER,
    response     TEXT,                  -- JSON (never a body/address)
    created_at   INTEGER NOT NULL,
    PRIMARY KEY (actor_email, key)
  );
  -- Normalized AgentEvents (never text_delta — those are coalesced into text).
  CREATE TABLE IF NOT EXISTS agent_events (
    session_id TEXT NOT NULL,
    seq        INTEGER NOT NULL,
    turn_id    TEXT NOT NULL,
    type       TEXT NOT NULL,
    payload    TEXT NOT NULL,          -- JSON AgentEvent
    at         INTEGER NOT NULL,
    PRIMARY KEY (session_id, seq)
  );

  CREATE TABLE IF NOT EXISTS device_auth_requests (
    id             TEXT PRIMARY KEY,
    client_id      TEXT NOT NULL,
    redirect_uri   TEXT NOT NULL,
    code_challenge TEXT NOT NULL,
    state          TEXT,
    label          TEXT,
    created_at     INTEGER NOT NULL,
    expires_at     INTEGER NOT NULL
  );
`);

// ── Prism MCP personal access tokens (WP6.1, auth/pat.ts) ────────────────────
// Bearer credentials for agents calling the Prism MCP endpoint (/mcp). ONLY the
// SHA-256 of the `pp_…` secret is stored. Each PAT is bound to ONE vault and
// resolves to its owner's ordinary user actor (role + grants recomputed per
// request), capped by `scope` (read → read-only tools only). Accepted on the MCP
// endpoint only — never as a general web credential. Row access lives in pat.ts.
db.exec(`
  CREATE TABLE IF NOT EXISTS mcp_pats (
    id           TEXT PRIMARY KEY,             -- pat_<random>, safe to show/list
    token_hash   TEXT NOT NULL UNIQUE,         -- sha256(pp_...) hex
    prefix       TEXT NOT NULL,                -- first chars of the token, for recognition in lists
    email        TEXT NOT NULL,                -- the subject (account) the PAT acts as
    vault_id     TEXT NOT NULL,                -- registry vault id the PAT is bound to
    scope        TEXT NOT NULL,                -- 'read' | 'write'
    label        TEXT,
    device_id    TEXT,                         -- native device that minted it (dies with the device)
    created_at   INTEGER NOT NULL,
    last_used_at INTEGER,
    expires_at   INTEGER NOT NULL,
    revoked_at   INTEGER
  );
  CREATE INDEX IF NOT EXISTS mcp_pats_email ON mcp_pats(email);
`);

// ── Folder / database sync configs (Client parity B, worker/sync-store.ts) ────
// The server ports of the desktop's GitHub folder sync (github-sync-configs.json)
// and Notion DATABASE sync (notion-sync-configs.json). No credential lives here:
// pushes use the vault's stored `github` / `notion` secret (tenant_secrets).
// sync_audit has one row per outbound write batch (and per config change): ids,
// repo/database names, counts and a scrubbed error — never note content.
db.exec(`
  CREATE TABLE IF NOT EXISTS github_sync_configs (
    id                TEXT PRIMARY KEY,
    vault_id          TEXT NOT NULL,
    vault_path        TEXT NOT NULL,
    owner             TEXT NOT NULL,
    repo              TEXT NOT NULL,
    branch            TEXT NOT NULL,
    file_extension    TEXT NOT NULL DEFAULT '.md',
    commit_strategy   TEXT NOT NULL,            -- per_save | batched | manual
    conflict_strategy TEXT NOT NULL,            -- local-wins | remote-wins
    auto_sync         INTEGER NOT NULL DEFAULT 0,
    allow_public      INTEGER NOT NULL DEFAULT 0, -- auto-sync into a PUBLIC repo needs this explicit opt-in
    repo_private      INTEGER,                  -- last seen visibility (1/0), null = unknown
    id_map            TEXT NOT NULL DEFAULT '{}', -- note id -> repo path
    blob_map          TEXT NOT NULL DEFAULT '{}', -- repo path -> blob sha Prism last wrote/saw
    last_synced       TEXT NOT NULL DEFAULT '',
    last_result       TEXT,                     -- JSON counts of the last push
    last_error        TEXT,
    imported_from     TEXT,                     -- desktop config id (import)
    created_by        TEXT NOT NULL,
    created_at        INTEGER NOT NULL,
    updated_at        INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS github_sync_configs_vault ON github_sync_configs(vault_id);
  CREATE UNIQUE INDEX IF NOT EXISTS github_sync_configs_target ON github_sync_configs(vault_id, vault_path, owner, repo, branch);
  CREATE TABLE IF NOT EXISTS notion_db_sync_configs (
    id                TEXT PRIMARY KEY,
    vault_id          TEXT NOT NULL,
    database_id       TEXT NOT NULL,
    database_name     TEXT NOT NULL,
    parachute_tag     TEXT NOT NULL,
    path_prefix       TEXT NOT NULL,
    property_map      TEXT NOT NULL DEFAULT '[]',
    title_property    TEXT NOT NULL,
    content_property  TEXT,
    sync_direction    TEXT NOT NULL,            -- bidirectional | pull | push
    conflict_strategy TEXT NOT NULL,            -- notion-wins | parachute-wins | newer-wins
    auto_sync         INTEGER NOT NULL DEFAULT 0,
    id_map            TEXT NOT NULL DEFAULT '{}', -- notion page id -> note id
    last_synced       TEXT NOT NULL DEFAULT '',
    last_result       TEXT,
    last_error        TEXT,
    created_by        TEXT NOT NULL,
    created_at        INTEGER NOT NULL,
    updated_at        INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS notion_db_sync_configs_vault ON notion_db_sync_configs(vault_id);
  CREATE TABLE IF NOT EXISTS sync_audit (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    ts         INTEGER NOT NULL,
    actor      TEXT NOT NULL,                   -- email, or "auto-sync" / "worker"
    vault_id   TEXT NOT NULL,
    kind       TEXT NOT NULL,                   -- github | notion-db
    config_id  TEXT,
    action     TEXT NOT NULL,                   -- init | push | push-file | auto-push | sync | import | update | remove
    target     TEXT NOT NULL,                   -- owner/repo@branch | notion database id
    status     TEXT NOT NULL,                   -- ok | noop | failed
    detail     TEXT,                            -- JSON counts / commit sha (never content)
    error      TEXT
  );
  CREATE INDEX IF NOT EXISTS sync_audit_ts ON sync_audit(ts);
`);

// Additive agent policy migration: old sessions retain their original profile.
for (const [table, fields] of Object.entries({
  agent_sessions: { permission_mode: "TEXT", policy_version: "INTEGER NOT NULL DEFAULT 1", pending_mode: "TEXT", request_id: "TEXT", request_hash: "TEXT" },
  agent_turns: { permission_mode: "TEXT", policy_version: "INTEGER", profile: "TEXT", request_id: "TEXT", request_hash: "TEXT", request_ready: "INTEGER NOT NULL DEFAULT 0", context_json: "TEXT NOT NULL DEFAULT '[]'" },
  // What vault content a collab snapshot is built on (see "collab doc state" below).
  collab_docs: { base_hash: "TEXT", ahead: "INTEGER NOT NULL DEFAULT 0", base_state: "BLOB", attempts: "TEXT", attempt_state: "BLOB", attempt_lens: "TEXT" },
  collab_unsaved: { reason: "TEXT", permanent: "INTEGER NOT NULL DEFAULT 0", attempts: "INTEGER NOT NULL DEFAULT 0", last_attempt: "INTEGER", next_attempt: "INTEGER NOT NULL DEFAULT 0" },
})) {
  const existing = new Set((db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map((column) => column.name));
  for (const [name, definition] of Object.entries(fields)) {
    if (!existing.has(name)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${definition}`);
  }
}
// What a live document held when the vault's copy REPLACED it because no merge
// could be trusted (collab.ts `foldVaultContent`): kept for the workspace owner,
// so nothing typed is silently destroyed. `body` = the document as plain text
// (code / CSV / scene JSON for the other kinds), `state` = its exact Yjs state.
db.exec(`
  CREATE TABLE IF NOT EXISTS collab_set_aside (
    id       INTEGER PRIMARY KEY AUTOINCREMENT,
    vault_id TEXT NOT NULL DEFAULT 'primary',
    name     TEXT NOT NULL,      -- note id
    at       INTEGER NOT NULL,
    reason   TEXT NOT NULL,      -- uncertain_base | no_base
    kind     TEXT NOT NULL,      -- document | code | spreadsheet | canvas
    body     TEXT NOT NULL,
    state    BLOB
  );
  CREATE INDEX IF NOT EXISTS collab_set_aside_note ON collab_set_aside(vault_id, name, at);
`);
db.exec(`
  CREATE UNIQUE INDEX IF NOT EXISTS agent_session_request ON agent_sessions(vault_id, owner_email, request_id) WHERE request_id IS NOT NULL;
  CREATE UNIQUE INDEX IF NOT EXISTS agent_turn_request ON agent_turns(session_id, request_id) WHERE request_id IS NOT NULL;
`);
// Comms projection (ARCHITECTURE §3.2). Rebuildable from sources + vault; the o_* override
// columns on comms_threads are the one non-derivable part. JSON columns are TEXT; no secrets.
db.exec(`
  CREATE TABLE IF NOT EXISTS comms_conversations (
    id TEXT PRIMARY KEY,
    network TEXT NOT NULL,
    source_ref TEXT NOT NULL,
    kind TEXT NOT NULL,
    title TEXT NOT NULL,
    title_source TEXT NOT NULL,
    avatar_json TEXT,
    last_event_at TEXT NOT NULL,
    last_preview_json TEXT,
    unread_count INTEGER NOT NULL DEFAULT 0,
    unread_trusted INTEGER NOT NULL DEFAULT 0,
    folder TEXT NOT NULL DEFAULT 'inbox',
    pinned INTEGER NOT NULL DEFAULT 0,
    muted INTEGER NOT NULL DEFAULT 0,
    archived INTEGER NOT NULL DEFAULT 0,
    triage TEXT,
    account_label TEXT,
    capabilities_json TEXT,
    vault_note_id TEXT
  );
  CREATE TABLE IF NOT EXISTS comms_threads (
    id TEXT PRIMARY KEY,
    person_id TEXT,
    o_pinned INTEGER,
    o_muted INTEGER,
    o_archived INTEGER,
    o_folder TEXT
  );
  CREATE TABLE IF NOT EXISTS comms_thread_members (
    thread_id TEXT NOT NULL,
    conversation_id TEXT NOT NULL,
    PRIMARY KEY (thread_id, conversation_id)
  );
  CREATE INDEX IF NOT EXISTS comms_thread_members_conv ON comms_thread_members(conversation_id);
  CREATE TABLE IF NOT EXISTS comms_messages (
    thread_id TEXT NOT NULL,
    source_event_id TEXT NOT NULL,
    sent_at TEXT NOT NULL,
    json TEXT NOT NULL,
    PRIMARY KEY (thread_id, source_event_id)
  );
  CREATE INDEX IF NOT EXISTS comms_messages_sent ON comms_messages(thread_id, sent_at, source_event_id);
  CREATE TABLE IF NOT EXISTS comms_events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    at INTEGER NOT NULL,
    kind TEXT NOT NULL,
    thread_id TEXT,
    payload_json TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS comms_events_at ON comms_events(at);
  CREATE INDEX IF NOT EXISTS comms_events_thread ON comms_events(thread_id, id);
  -- The edited text of a conversation's latest edit (e2e B2): the vault stores an edit's
  -- m.replace fallback ("* …") as the latest line; the preview uses this while the vault's
  -- lastMessageEventId is that edit. One row per conversation.
  CREATE TABLE IF NOT EXISTS comms_edit_previews (
    conversation_id TEXT PRIMARY KEY,
    event_id TEXT NOT NULL,
    text TEXT NOT NULL
  );
  -- The owner's own Matrix senders as the last projection rebuild knew them (comms/owner.ts):
  -- his bridge ghosts (detected), the owner person note's ids (configured / person). Rebuildable.
  CREATE TABLE IF NOT EXISTS comms_owner_senders (
    mxid TEXT PRIMARY KEY,
    source TEXT NOT NULL,
    stats_json TEXT
  );
  -- What a conversation's projected preview/folder were computed WITH (comms/project.ts): a hash
  -- of the self-id set (owner epoch) and the latest sender. A reused source preview / folder is
  -- valid only under the same epoch — rows from a build that knew fewer owner ids are re-derived.
  CREATE TABLE IF NOT EXISTS comms_projection_evidence (
    conversation_id TEXT PRIMARY KEY,
    owner_epoch TEXT NOT NULL,
    preview_sender TEXT
  );
  -- Networks whose earlier detected owner ghost was dropped: nothing new is auto-detected there
  -- until COMMS_OWNER_GHOSTS or POST /api/comms/admin/owner-ids/reset (comms/owner.ts).
  CREATE TABLE IF NOT EXISTS comms_owner_blocks (
    network TEXT PRIMARY KEY,
    at INTEGER NOT NULL
  );
  -- Comms send ledger (comms/send.ts): one row per client-chosen message id. Idempotency
  -- (same clientId = same result), the Matrix txn id's retry window, and eventId → clientId
  -- for the echo. Ids and hashes only — never a body, a filename or a credential.
  CREATE TABLE IF NOT EXISTS comms_sends (
    client_id TEXT PRIMARY KEY,
    actor_email TEXT NOT NULL,
    thread_id TEXT NOT NULL,
    kind TEXT NOT NULL,
    request_hash TEXT NOT NULL,
    cred_hash TEXT,
    state TEXT NOT NULL,
    event_id TEXT,
    attempts INTEGER NOT NULL DEFAULT 1,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS comms_sends_event ON comms_sends(event_id);
  CREATE INDEX IF NOT EXISTS comms_sends_created ON comms_sends(created_at);
  -- A Comms send's echo that arrived BEFORE its 200 (BlueBubbles' tempGuid prism-<clientId> on the
  -- webhook): source message id → clientId, so the echo carries clientId (send-ledger.ts).
  CREATE TABLE IF NOT EXISTS comms_echo_ids (
    event_id TEXT PRIMARY KEY,
    client_id TEXT NOT NULL,
    created_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS comms_echo_ids_created ON comms_echo_ids(created_at);
`);
// Triage status (comms/triage.ts): derived from the thread note's tags at projection time and kept
// fresh by comms/status-sync.ts. Existing rows read "unclassified" until the next rebuild.
/** Idempotent: add comms_conversations.status to a database made before it existed. */
export function migrateCommsStatus(target: { prepare(sql: string): { all(): unknown[] }; exec(sql: string): unknown }): void {
  if (!(target.prepare(`PRAGMA table_info(comms_conversations)`).all() as { name: string }[]).some((c) => c.name === "status"))
    target.exec(`ALTER TABLE comms_conversations ADD COLUMN status TEXT NOT NULL DEFAULT 'unclassified'`);
}
migrateCommsStatus(db);
/** Idempotent: add comms_conversations.search_text (comms/search-text.ts), fill rows that lack it, and
 *  refresh email rows written before the subject was searchable (only the rows that differ). */
export function migrateCommsSearch(target: typeof db): void {
  if (!(target.prepare(`PRAGMA table_info(comms_conversations)`).all() as { name: string }[]).some((c) => c.name === "search_text"))
    target.exec(`ALTER TABLE comms_conversations ADD COLUMN search_text TEXT`);
  const rows = target.prepare(`SELECT id, title, last_preview_json, search_text FROM comms_conversations
    WHERE search_text IS NULL OR last_preview_json LIKE '%"subject":%'`).all() as { id: string; title: string; last_preview_json: string | null; search_text: string | null }[];
  if (!rows.length) return;
  const upd = target.prepare(`UPDATE comms_conversations SET search_text = ? WHERE id = ?`);
  target.transaction(() => {
    for (const r of rows) {
      let preview: { text?: unknown; subject?: unknown } | null = null;
      try {
        preview = r.last_preview_json ? (JSON.parse(r.last_preview_json) as { text?: unknown; subject?: unknown } | null) : null;
      } catch { /* a corrupt preview searches by title only */ }
      const text = searchTextOf(r.title ?? "", preview);
      if (text !== r.search_text) upd.run(text, r.id);
    }
  })();
}
migrateCommsSearch(db);
/** Idempotent (sprint Task 8): the owner's pin order (comms_threads.o_pin_order, an owner
 *  override like o_pinned — not rebuildable) and the newest read receipt per (room, reader)
 *  (comms_receipts, rebuildable from the homeserver's receipts; comms/receipts.ts). */
export function migrateCommsPinsReceipts(target: typeof db): void {
  if (!(target.prepare(`PRAGMA table_info(comms_threads)`).all() as { name: string }[]).some((c) => c.name === "o_pin_order"))
    target.exec(`ALTER TABLE comms_threads ADD COLUMN o_pin_order INTEGER`);
  target.exec(`
    CREATE TABLE IF NOT EXISTS comms_receipts (
      room_id TEXT NOT NULL,
      user_id TEXT NOT NULL,
      event_id TEXT NOT NULL,
      event_ts INTEGER,
      read_at INTEGER NOT NULL,
      name TEXT,
      PRIMARY KEY (room_id, user_id)
    );
  `);
}
migrateCommsPinsReceipts(db);
/** Idempotent (sprint Task 9): owner folders + their members (owner data, not rebuildable), the
 *  undo record of a row's Status change (comms/thread-actions.ts), and when the owner archived a
 *  thread (comms_threads.o_archived_at: with "Keep chats archived" off, a message arriving after it
 *  un-archives, as Messages does). */
export function migrateCommsFolders(target: typeof db): void {
  if (!(target.prepare(`PRAGMA table_info(comms_threads)`).all() as { name: string }[]).some((c) => c.name === "o_archived_at"))
    target.exec(`ALTER TABLE comms_threads ADD COLUMN o_archived_at TEXT`);
  target.exec(`
    CREATE TABLE IF NOT EXISTS comms_folders (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      position INTEGER NOT NULL,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS comms_folder_members (
      folder_id TEXT NOT NULL,
      thread_id TEXT NOT NULL,
      added_at INTEGER NOT NULL,
      PRIMARY KEY (folder_id, thread_id)
    );
    CREATE INDEX IF NOT EXISTS comms_folder_members_thread ON comms_folder_members(thread_id);
    CREATE TABLE IF NOT EXISTS comms_status_undo (
      id TEXT PRIMARY KEY,
      thread_id TEXT NOT NULL,
      note_id TEXT NOT NULL,
      added_json TEXT NOT NULL,
      removed_json TEXT NOT NULL,
      status TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      undone_at INTEGER
    );
  `);
}
migrateCommsFolders(db);
/**
 * Idempotent, additive (Telegram forums, owner-testing round 5): a Telegram forum is ONE display
 * thread whose topics are sub-conversations (comms/forums.ts).
 *   comms_conversations.forum_id / forum_topic  a topic room's forum (the forum's aggregate
 *                        conversation id) and its Telegram topic id. NULL for every other room.
 *   comms_events.cache_id  the topic window a forum message event belongs to (the event's
 *                        thread_id is the forum's display thread; window freshness is per topic).
 *   comms_thread_redirects  per-topic thread ids that became the forum thread (open clients,
 *                        notifications and deep links keep working). Owner-visible ids: kept.
 *   comms_forum_threads  forum display threads and whether the per-topic threads' owner state
 *                        (archive, mute, pins, folders, read marker) was merged into them yet.
 *   comms_forum_cursors  "All topics" paging state (one row per opaque cursor; a day's TTL).
 */
export function migrateCommsForums(target: typeof db): void {
  const conv = target.prepare(`PRAGMA table_info(comms_conversations)`).all() as { name: string }[];
  if (!conv.some((c) => c.name === "forum_id")) target.exec(`ALTER TABLE comms_conversations ADD COLUMN forum_id TEXT`);
  if (!conv.some((c) => c.name === "forum_topic")) target.exec(`ALTER TABLE comms_conversations ADD COLUMN forum_topic TEXT`);
  if (!(target.prepare(`PRAGMA table_info(comms_events)`).all() as { name: string }[]).some((c) => c.name === "cache_id"))
    target.exec(`ALTER TABLE comms_events ADD COLUMN cache_id TEXT`);
  target.exec(`
    CREATE INDEX IF NOT EXISTS comms_conversations_forum ON comms_conversations(forum_id);
    CREATE INDEX IF NOT EXISTS comms_events_cache ON comms_events(cache_id, id) WHERE cache_id IS NOT NULL;
    CREATE TABLE IF NOT EXISTS comms_thread_redirects (
      from_id TEXT PRIMARY KEY,
      to_id TEXT NOT NULL,
      at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS comms_forum_threads (
      thread_id TEXT PRIMARY KEY,
      forum_key TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      merged INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS comms_forum_cursors (
      id TEXT PRIMARY KEY,
      thread_id TEXT NOT NULL,
      state_json TEXT NOT NULL,
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS comms_forum_cursors_created ON comms_forum_cursors(created_at);
    -- What each per-topic thread held when it was merged into its forum (review I-3): archive, mute,
    -- pin, folder override, owner folders, read marker. Owner data: kept, so a merge decision
    -- (e.g. a partly muted forum ending unmuted) can be looked at and undone by hand.
    -- A forum topic's own read point (fix round 1, I-4): reading ONE topic moves it, not the
    -- forum's marker (comms_read_markers). Keyed by the topic's cache id th_<conversation>.
    CREATE TABLE IF NOT EXISTS comms_topic_read_markers (
      cache_id TEXT PRIMARY KEY,
      thread_id TEXT NOT NULL,
      read_at TEXT NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS comms_forum_merge_log (
      old_thread_id TEXT PRIMARY KEY,
      forum_thread_id TEXT NOT NULL,
      conversation_id TEXT NOT NULL,
      state_json TEXT NOT NULL,
      at INTEGER NOT NULL
    );
  `);
}
migrateCommsForums(db);
db.exec(`
  CREATE INDEX IF NOT EXISTS comms_conversations_status ON comms_conversations(status);
  -- Who is in a conversation, as far as people are concerned (rebuildable): every non-self member of a
  -- DM (their bridge ghost id — a phone / Telegram id for call routing), and the members of a group
  -- that the people index maps to a person note. member_id is lowercased.
  CREATE TABLE IF NOT EXISTS comms_conversation_members (
    conversation_id TEXT NOT NULL,
    member_id TEXT NOT NULL,
    person_id TEXT,
    PRIMARY KEY (conversation_id, member_id)
  );
  CREATE INDEX IF NOT EXISTS comms_conversation_members_person ON comms_conversation_members(person_id);
  -- New-conversation / recipients lookups by handle (tel:+E164, mailto:…).
  CREATE INDEX IF NOT EXISTS comms_conversation_members_member ON comms_conversation_members(member_id);
  -- Email in Comms (comms/email.ts, COMMS_EMAIL_ENABLED): the vault's email notes indexed per
  -- conversation (rebuildable). meta_json = the header facts a bubble needs (from/to/cc/subject/
  -- labels/attachment names); snippet = the start of the body for the list preview (filled lazily).
  CREATE TABLE IF NOT EXISTS comms_email_messages (
    conversation_id TEXT NOT NULL,
    note_id TEXT NOT NULL,
    message_id TEXT NOT NULL,
    sent_at TEXT NOT NULL,
    is_self INTEGER NOT NULL DEFAULT 0,
    note_version TEXT,
    meta_json TEXT NOT NULL,
    snippet TEXT,
    PRIMARY KEY (conversation_id, note_id)
  );
  CREATE INDEX IF NOT EXISTS comms_email_messages_sent ON comms_email_messages(conversation_id, sent_at);
  -- Replies / new emails the owner sent from Comms (the vault syncs INBOX only): the echo kept so
  -- the conversation shows them. NOT rebuildable — the one record of a Comms-sent email body.
  CREATE TABLE IF NOT EXISTS comms_email_sent (
    conversation_id TEXT NOT NULL,
    event_id TEXT NOT NULL,
    sent_at TEXT NOT NULL,
    json TEXT NOT NULL,
    PRIMARY KEY (conversation_id, event_id)
  );
  CREATE INDEX IF NOT EXISTS comms_conversations_note ON comms_conversations(vault_note_id);
`);
// Comms full search (comms/search-index.ts, comms/search-vault.ts). Rebuildable: everything here is
// derived from projected messages and the vault's message-thread / message-archive notes.
//   comms_search_rows     one indexed message (origin live = a projected message, vault = a transcript
//                         line); rowid = the FTS row. dedupe_key = thread note (or thread) + UTC minute +
//                         folded body, so a message seen live AND in the vault transcript is one row.
//   comms_search_fts      FTS5 over the body (unicode61, diacritics folded).
//   comms_search_sources  the vault notes the history indexer has seen: version indexed vs current.
//   comms_search_media    photos and links of projected messages (~90 days).
db.exec(`
  CREATE TABLE IF NOT EXISTS comms_search_rows (
    id INTEGER PRIMARY KEY,
    dedupe_key TEXT NOT NULL UNIQUE,
    origin TEXT NOT NULL,
    thread_id TEXT,
    thread_note_id TEXT,
    source_note_id TEXT,
    message_id TEXT,
    sender_name TEXT NOT NULL,
    from_self INTEGER NOT NULL DEFAULT 0,
    sent_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS comms_search_rows_source ON comms_search_rows(source_note_id);
  CREATE INDEX IF NOT EXISTS comms_search_rows_thread ON comms_search_rows(thread_id, message_id);
  CREATE INDEX IF NOT EXISTS comms_search_rows_note ON comms_search_rows(thread_note_id, sent_at);
  CREATE VIRTUAL TABLE IF NOT EXISTS comms_search_fts USING fts5(body, tokenize = 'unicode61 remove_diacritics 2');
  CREATE TABLE IF NOT EXISTS comms_search_sources (
    note_id TEXT PRIMARY KEY,
    path TEXT,
    thread_note_id TEXT,
    updated_at TEXT,
    indexed_at TEXT,
    state TEXT NOT NULL DEFAULT 'pending',
    attempts INTEGER NOT NULL DEFAULT 0,
    entries INTEGER NOT NULL DEFAULT 0
  );
  CREATE INDEX IF NOT EXISTS comms_search_sources_state ON comms_search_sources(state, updated_at);
  CREATE TABLE IF NOT EXISTS comms_search_media (
    key TEXT PRIMARY KEY,
    thread_id TEXT NOT NULL,
    message_id TEXT NOT NULL,
    kind TEXT NOT NULL,
    sent_at INTEGER NOT NULL,
    sender_name TEXT NOT NULL,
    from_self INTEGER NOT NULL DEFAULT 0,
    folded TEXT NOT NULL,
    json TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS comms_search_media_kind ON comms_search_media(kind, sent_at, key);
  CREATE INDEX IF NOT EXISTS comms_search_media_msg ON comms_search_media(thread_id, message_id);
  -- Indexed messages per conversation scope (the thread note, else 't:' || thread id), kept by
  -- triggers so "People to tidy" never scans the index (review I3).
  CREATE TABLE IF NOT EXISTS comms_search_counts (
    scope TEXT PRIMARY KEY,
    n INTEGER NOT NULL
  );
  CREATE TRIGGER IF NOT EXISTS comms_search_rows_count_ins AFTER INSERT ON comms_search_rows BEGIN
    INSERT INTO comms_search_counts (scope, n) VALUES (COALESCE(NEW.thread_note_id, 't:' || NEW.thread_id), 1)
      ON CONFLICT(scope) DO UPDATE SET n = n + 1;
  END;
  CREATE TRIGGER IF NOT EXISTS comms_search_rows_count_del AFTER DELETE ON comms_search_rows BEGIN
    UPDATE comms_search_counts SET n = n - 1 WHERE scope = COALESCE(OLD.thread_note_id, 't:' || OLD.thread_id);
  END;
  CREATE TRIGGER IF NOT EXISTS comms_search_rows_count_upd AFTER UPDATE OF thread_id, thread_note_id ON comms_search_rows
    WHEN COALESCE(OLD.thread_note_id, 't:' || OLD.thread_id) IS NOT COALESCE(NEW.thread_note_id, 't:' || NEW.thread_id) BEGIN
    UPDATE comms_search_counts SET n = n - 1 WHERE scope = COALESCE(OLD.thread_note_id, 't:' || OLD.thread_id);
    INSERT INTO comms_search_counts (scope, n) VALUES (COALESCE(NEW.thread_note_id, 't:' || NEW.thread_id), 1)
      ON CONFLICT(scope) DO UPDATE SET n = n + 1;
  END;
  CREATE TABLE IF NOT EXISTS comms_search_meta (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );
`);
/**
 * Idempotent: the search index's format version. A different (older) format is dropped and
 * rebuilt — every row is derived (projected messages are indexed again as they pass, the vault
 * history indexer re-reads its notes). v2 = NFKC text (review I1), per-line rows, counts.
 */
export const COMMS_SEARCH_FORMAT = "2";
export function migrateCommsSearchIndex(target: typeof db): void {
  if (!(target.prepare(`PRAGMA table_info(comms_search_sources)`).all() as { name: string }[]).some((c) => c.name === "indexed_ms"))
    target.exec(`ALTER TABLE comms_search_sources ADD COLUMN indexed_ms INTEGER`);
  const v = (target.prepare(`SELECT value FROM comms_search_meta WHERE key = 'format'`).get() as { value: string } | undefined)?.value;
  if (v === COMMS_SEARCH_FORMAT) return;
  target.transaction(() => {
    target.exec(`DELETE FROM comms_search_fts; DELETE FROM comms_search_rows; DELETE FROM comms_search_counts; DELETE FROM comms_search_sources;`);
    target.prepare(`INSERT INTO comms_search_meta (key, value) VALUES ('format', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`).run(COMMS_SEARCH_FORMAT);
  })();
}
migrateCommsSearchIndex(db);
// Comms link previews (comms/link-previews.ts). Rebuildable caches.
//   comms_link_candidates  every message the timeline / stream handed out with a `link`: the only
//                          URLs the fetch route will ever fetch (90 days). tapped_at = the owner asked.
//   comms_link_previews    one row per URL (by sha256): the parsed preview or why there is none.
db.exec(`
  CREATE TABLE IF NOT EXISTS comms_link_candidates (
    thread_id TEXT NOT NULL,
    message_id TEXT NOT NULL,
    url TEXT NOT NULL,
    auto INTEGER NOT NULL,
    tapped_at INTEGER,
    at INTEGER NOT NULL,
    PRIMARY KEY (thread_id, message_id)
  );
  CREATE INDEX IF NOT EXISTS comms_link_candidates_at ON comms_link_candidates (at);
  CREATE TABLE IF NOT EXISTS comms_link_previews (
    url_hash TEXT PRIMARY KEY,
    url TEXT NOT NULL,
    meta_json TEXT,
    image_ref TEXT,
    status TEXT NOT NULL,
    fetched_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS comms_link_previews_fetched ON comms_link_previews (fetched_at);
`);
// Comms contact tidy-up (comms/tidy.ts). Not rebuildable: the owner's choices.
//   comms_tidy_ignored  DM counterparts the owner chose to ignore (never listed / prompted again).
//   comms_tidy_actions  every link / create / ignore with what undo needs: the person-note fields
//                       before and after the write (never a message body), and the note version.
db.exec(`
  CREATE TABLE IF NOT EXISTS comms_tidy_ignored (
    member_id TEXT PRIMARY KEY,
    thread_id TEXT NOT NULL,
    at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS comms_tidy_actions (
    id TEXT PRIMARY KEY,
    kind TEXT NOT NULL,
    thread_id TEXT NOT NULL,
    member_ids TEXT NOT NULL,
    person_id TEXT,
    person_name TEXT,
    before_json TEXT,
    after_json TEXT,
    after_updated_at TEXT,
    recommendation_ids TEXT,
    actor TEXT NOT NULL,
    at INTEGER NOT NULL,
    undone_at INTEGER
  );
  CREATE INDEX IF NOT EXISTS comms_tidy_actions_at ON comms_tidy_actions(at);
`);
// Batch tidy (scripts/comms-batch-tidy.ts): every action a batch takes carries its batch id, so the
// batch resumes (what is done is skipped) and undoes as one. Additive, idempotent.
if (!(db.prepare(`PRAGMA table_info(comms_tidy_actions)`).all() as { name: string }[]).some((c) => c.name === "batch_id")) {
  db.exec(`ALTER TABLE comms_tidy_actions ADD COLUMN batch_id TEXT`);
}
// thread_links: the message-thread notes a link / create gave a `messages-with` edge to the person
// ([{noteId, added}] — added=false: the edge was already there and undo leaves it).
if (!(db.prepare(`PRAGMA table_info(comms_tidy_actions)`).all() as { name: string }[]).some((c) => c.name === "thread_links")) {
  db.exec(`ALTER TABLE comms_tidy_actions ADD COLUMN thread_links TEXT`);
}
db.exec(`CREATE INDEX IF NOT EXISTS comms_tidy_actions_batch ON comms_tidy_actions(batch_id, thread_id) WHERE batch_id IS NOT NULL`);
// BlueBubbles (iMessage/SMS) connector state (bluebubbles/*). No secrets: the password and the
// webhook secret live in tenant_secrets (kind "bluebubbles"). Everything here is rebuildable
// except the send ledger (the idempotency record of what the owner sent).
//   bluebubbles_seen      message GUIDs whose vault outcome is final (written / excluded)
//   bluebubbles_tapbacks  the current tapback per (target message, sender): Apple keeps one each
//   bluebubbles_chats     chat metadata cache (participants, name, style) for the projection
//   bluebubbles_send      send ledger: clientId → outcome (BlueBubbles' tempGuid dedupe is in-flight only)
//   bluebubbles_chat_service  per chat: the service (imessage|sms) of the newest message seen with one —
//                         macOS 26's unified `any;…` GUIDs name none (service '' at 0 = probed, none found)
db.exec(`
  CREATE TABLE IF NOT EXISTS bluebubbles_seen (
    guid TEXT PRIMARY KEY,
    at INTEGER NOT NULL,
    outcome TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS bluebubbles_tapbacks (
    target_guid TEXT NOT NULL,
    sender TEXT NOT NULL,
    key TEXT NOT NULL,
    message_guid TEXT NOT NULL,
    at INTEGER NOT NULL,
    PRIMARY KEY (target_guid, sender)
  );
  CREATE TABLE IF NOT EXISTS bluebubbles_chats (
    guid TEXT PRIMARY KEY,
    json TEXT NOT NULL,
    at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS bluebubbles_chat_service (
    chat_guid TEXT PRIMARY KEY,
    service TEXT NOT NULL,
    at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS bluebubbles_send (
    client_id TEXT PRIMARY KEY,
    chat_guid TEXT NOT NULL,
    kind TEXT NOT NULL,
    digest TEXT NOT NULL,
    state TEXT NOT NULL,
    message_guid TEXT,
    error TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    attempt_at INTEGER NOT NULL DEFAULT 0
  );
`);
if (!(db.prepare(`PRAGMA table_info(comms_owner_senders)`).all() as { name: string }[]).some((c) => c.name === "stats_json"))
  db.exec(`ALTER TABLE comms_owner_senders ADD COLUMN stats_json TEXT`);
// Timeline paging state (comms/timeline.ts). A client only ever sees the opaque cursor id; the
// Matrix token and the relations still waiting for an older page stay here. Pure cache: a table
// from an older shape (pre fix round 1, never deployed) is dropped and recreated.
for (const [t, col] of [["comms_timeline_cursors", "mode"], ["comms_timeline_windows", "pending_hash"]] as const) {
  const cols = db.prepare(`PRAGMA table_info(${t})`).all() as { name: string }[];
  if (cols.length && !cols.some((c) => c.name === col)) db.exec(`DROP TABLE ${t}`);
}
db.exec(`
  CREATE TABLE IF NOT EXISTS comms_timeline_cursors (
    id TEXT PRIMARY KEY,
    thread_id TEXT NOT NULL,
    room_id TEXT NOT NULL,
    mode TEXT NOT NULL,
    source_from TEXT,
    before_msg TEXT,
    before_ts TEXT,
    pending_hash TEXT NOT NULL,
    created_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS comms_timeline_cursors_thread ON comms_timeline_cursors(thread_id, created_at);
  CREATE INDEX IF NOT EXISTS comms_timeline_cursors_created ON comms_timeline_cursors(created_at);
  CREATE INDEX IF NOT EXISTS comms_timeline_cursors_pending ON comms_timeline_cursors(pending_hash);
  -- The window cache's newest page: the comms_events id it is current as of, the room it was
  -- read from, and where the source continues below it.
  CREATE TABLE IF NOT EXISTS comms_timeline_windows (
    thread_id TEXT PRIMARY KEY,
    room_id TEXT NOT NULL,
    event_mark INTEGER NOT NULL,
    source_from TEXT,
    pending_hash TEXT NOT NULL,
    filled_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS comms_timeline_windows_pending ON comms_timeline_windows(pending_hash);
  -- Pending relations, stored once per distinct set (sha256 of the JSON) and referenced by hash.
  CREATE TABLE IF NOT EXISTS comms_timeline_pending (
    hash TEXT PRIMARY KEY,
    json TEXT NOT NULL
  );
`);
// Comms notifications + read state (Sprint Task 1, comms/read-state.ts, comms/notify.ts). Additive,
// idempotent. No message content is stored here.
//   comms_read_markers   the owner's last-read point per display thread (ISO sentAt) + a manual
//                        "mark as unread" flag. No row = never marked (the source's own guess shows).
//   comms_thread_verdicts the last triage verdict a thread had (ingest strips the tags when a new
//                        message arrives, so the arrival-time decision needs the previous one).
//   comms_notify_log     message ids already notified (dedupe; pruned after 7 days).
//   comms_apns_tokens    Comms app APNs registrations (apns_tokens' CHECK names prism|omni only and
//                        SQLite cannot widen a CHECK in place). One row per device credential.
db.exec(`
  CREATE TABLE IF NOT EXISTS comms_read_markers (
    thread_id TEXT PRIMARY KEY,
    read_at TEXT NOT NULL DEFAULT '',
    manual_unread INTEGER NOT NULL DEFAULT 0,
    updated_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS comms_thread_verdicts (
    thread_id TEXT PRIMARY KEY,
    status TEXT NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS comms_notify_log (
    thread_id TEXT NOT NULL,
    message_id TEXT NOT NULL,
    at INTEGER NOT NULL,
    PRIMARY KEY (thread_id, message_id)
  );
  CREATE INDEX IF NOT EXISTS comms_notify_log_at ON comms_notify_log(at);
  CREATE TABLE IF NOT EXISTS comms_apns_tokens (
    device_id    TEXT PRIMARY KEY REFERENCES device_tokens(id) ON DELETE CASCADE,
    token        TEXT NOT NULL,
    environment  TEXT NOT NULL CHECK (environment IN ('sandbox', 'production')),
    platform     TEXT NOT NULL CHECK (platform IN ('ios', 'macos')),
    owner_email  TEXT NOT NULL,
    vault_id     TEXT NOT NULL,
    created_at   INTEGER NOT NULL,
    last_seen_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS comms_apns_tokens_owner ON comms_apns_tokens(owner_email);
`);
// Omni notes the owner closed in a Comms conversation (owner-testing round 4): one row per
// (Comms thread, Omni turn). GET /threads/:id/omni leaves a dismissed turn's note out on every
// device. Ids only — no note text. Additive, idempotent.
db.exec(`
  CREATE TABLE IF NOT EXISTS comms_omni_dismissed (
    thread_id TEXT NOT NULL,
    turn_id   TEXT NOT NULL,
    at        INTEGER NOT NULL,
    PRIMARY KEY (thread_id, turn_id)
  );
`);
// Which Comms thread an Omni-in-Comms thread belongs to (`omniThreadFor` is a one-way hash). Written when the owner
// asks Omni; read by the loopback media hook that sends a chat photo to Media Studio. Ids only. Additive, idempotent.
db.exec(`
  CREATE TABLE IF NOT EXISTS comms_omni_links (
    omni_thread_id  TEXT PRIMARY KEY,
    comms_thread_id TEXT NOT NULL,
    at              INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS comms_omni_links_comms ON comms_omni_links(comms_thread_id);
`);
db.exec(`CREATE TABLE IF NOT EXISTS agent_policy_audit (
  id INTEGER PRIMARY KEY, session_id TEXT NOT NULL, actor TEXT NOT NULL,
  from_mode TEXT NOT NULL, to_mode TEXT NOT NULL, policy_version INTEGER NOT NULL,
  state TEXT NOT NULL, at INTEGER NOT NULL
)`);

// Migration: accounts now carry a password (CREATE TABLE will not alter old databases).
{
  const cols = db.prepare("PRAGMA table_info(users)").all() as Array<{ name: string }>;
  if (!cols.some((c) => c.name === "password_hash")) {
    db.exec("ALTER TABLE users ADD COLUMN password_hash TEXT");
  }
  // Migration: accounts gained a profile avatar (a small data: URL, bounded at
  // the API). Used to identify a person on their comments/cursors/edits.
  if (!cols.some((c) => c.name === "avatar")) {
    db.exec("ALTER TABLE users ADD COLUMN avatar TEXT");
  }
}

// Migration (WP2.1 L3): an MCP token minted while authenticated by a native
// device token records that device, so revoking the device revokes it too.
{
  const cols = db.prepare("PRAGMA table_info(mcp_tokens)").all() as Array<{ name: string }>;
  if (cols.length && !cols.some((c) => c.name === "device_id")) {
    db.exec("ALTER TABLE mcp_tokens ADD COLUMN device_id TEXT");
  }
}

// Migration: peers gained a collab_url (the peer hub's /collab WS URL) so the
// FederationManager can self-discover endpoints instead of taking them from the
// caller. Add the column to an older db.
{
  const cols = db.prepare("PRAGMA table_info(peers)").all() as Array<{ name: string }>;
  if (cols.length && !cols.some((c) => c.name === "collab_url")) {
    db.exec("ALTER TABLE peers ADD COLUMN collab_url TEXT");
  }
}

// Migration: publications gained per-site "tending" controls — a list of note
// ids to DROP from the public set even though they match the tag/path. Add the
// column to an older db (CREATE TABLE IF NOT EXISTS won't alter an existing one).
{
  const cols = db.prepare("PRAGMA table_info(publications)").all() as Array<{ name: string }>;
  if (cols.length && !cols.some((c) => c.name === "excluded_note_ids")) {
    db.exec("ALTER TABLE publications ADD COLUMN excluded_note_ids TEXT");
  }
}

// ── Multi-tenancy migration (Phase 1): vault_id across every access-control,
// collab, and federation table. Additive with DEFAULT 'primary' — every existing
// row belongs to the env primary vault, so a single-vault deploy is byte-identical
// after the migration. (CREATE TABLE IF NOT EXISTS won't alter an existing table.)
// `collab_docs` also needs its PRIMARY KEY widened from (name) to (vault_id, name)
// since a note id is only unique WITHIN a vault — that PK rebuild is a separate,
// carefully-guarded step (see below); here we just add the column.
for (const table of [
  "grants",
  "capabilities",
  "publications",
  "spaces",
  "federated_notes",
  "collab_docs",
  "pending_suggestions",
  "federation_mirror_requests",
  "federation_outbox",
]) {
  const cols = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
  if (cols.length && !cols.some((c) => c.name === "vault_id")) {
    db.exec(`ALTER TABLE ${table} ADD COLUMN vault_id TEXT NOT NULL DEFAULT 'primary'`);
  }
}
// Composite indexes so per-vault grant lookups stay fast (the hot path: load a
// subject's grants within the active vault).
db.exec(`
  CREATE INDEX IF NOT EXISTS grants_vault_subject  ON grants(vault_id, subject_type, subject);
  CREATE INDEX IF NOT EXISTS grants_vault_resource ON grants(vault_id, resource_type, resource);
`);

// APNs applications are selected by the authenticated native client, never a client topic.
// Existing installations retain Prism registration and device pairing.
{
  const cols = db.prepare("PRAGMA table_info(apns_tokens)").all() as Array<{ name: string }>;
  if (!cols.some(c => c.name === "application")) {
    db.exec("ALTER TABLE apns_tokens ADD COLUMN application TEXT NOT NULL DEFAULT 'prism' CHECK (application IN ('prism', 'omni'))");
  }
}

// Notification content is a per-registration choice (generic | title | title_preview).
{
  const cols = db.prepare("PRAGMA table_info(apns_tokens)").all() as Array<{ name: string }>;
  if (!cols.some(c => c.name === "preview")) {
    db.exec("ALTER TABLE apns_tokens ADD COLUMN preview TEXT NOT NULL DEFAULT 'generic' CHECK (preview IN ('generic', 'title', 'title_preview'))");
  }
}

// Omni Phase 1 (informative notifications): the owner chose a headline + short summary as
// Omni's default. A stored `generic` cannot be told apart from "never chose" (the app sent
// `generic` as its default on every registration), so every existing Omni registration moves
// to `title_preview` ONCE. Generic stays selectable: a later registration that sends
// `generic` is kept. Prism (non-Omni) registrations are untouched.
export const migrateOmniPushPreviewDefault = db.transaction((): number => {
  const flag = (db.prepare("SELECT value FROM settings WHERE key = ?").get("omni_push_preview_default_v1") as { value: string } | undefined)?.value;
  if (flag === "done") return 0;
  const moved = db.prepare("UPDATE apns_tokens SET preview = 'title_preview' WHERE application = 'omni' AND preview = 'generic'").run().changes;
  if (moved) console.log(`[db] omni push: ${moved} registration(s) moved to title_preview (Phase 1 default)`);
  db.prepare("INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run("omni_push_preview_default_v1", "done");
  return moved;
});
migrateOmniPushPreviewDefault();

// TTL / expiry on grants (Phase 4.3): a nullable epoch-ms deadline. NULL = never
// expires (every existing grant → byte-identical behavior). Today only PEER
// grants honor it (time-boxed federation access); grantsForPeer filters expired.
{
  const cols = db.prepare(`PRAGMA table_info(grants)`).all() as Array<{ name: string }>;
  if (cols.length && !cols.some((c) => c.name === "expires_at")) {
    db.exec(`ALTER TABLE grants ADD COLUMN expires_at INTEGER`);
  }
}

// Capability list on grants (P1): a nullable JSON array of Cap names. NULL — the
// value every existing row keeps — means "derive the caps from `level`", so the
// whole pre-caps corpus of grants behaves byte-identically. A non-null list is
// authoritative for the caps path, and the row's `level` is kept coherent with
// it by upsertGrant/addGrant (level = levelForCaps(caps)).
{
  const cols = db.prepare(`PRAGMA table_info(grants)`).all() as Array<{ name: string }>;
  if (cols.length && !cols.some((c) => c.name === "caps")) {
    db.exec(`ALTER TABLE grants ADD COLUMN caps TEXT`);
  }
}

// `collab_docs` PRIMARY KEY rebuild: (name) → (vault_id, name). SQLite can't
// alter a PK in place, so copy-then-swap inside a transaction — the one
// non-additive migration. Version-gated (runs once) and a no-op when the table
// is already composite (fresh DBs get the composite PK from CREATE TABLE above).
// Existing rows carry vault_id='primary' from the ADD COLUMN default, so a
// single-vault deploy keeps every doc's CRDT state byte-for-byte.
{
  // Self-contained settings I/O — this runs at module load, BEFORE the shared
  // getSetting/setSetting prepared statements below are initialized.
  const flag = (db.prepare("SELECT value FROM settings WHERE key = ?").get("collab_docs_pk_v2") as { value: string } | undefined)?.value;
  if (flag !== "done") {
    const cols = db.prepare(`PRAGMA table_info(collab_docs)`).all() as Array<{ name: string; pk: number }>;
    const pkCols = cols.filter((c) => c.pk > 0).map((c) => c.name);
    const alreadyComposite = pkCols.length === 2 && pkCols.includes("vault_id") && pkCols.includes("name");
    if (cols.length && !alreadyComposite) {
      const rebuild = db.transaction(() => {
        db.exec(`CREATE TABLE collab_docs_v2 (
          vault_id          TEXT NOT NULL DEFAULT 'primary',
          name              TEXT NOT NULL,
          state             BLOB NOT NULL,
          source_updated_at INTEGER,
          updated_at        INTEGER NOT NULL,
          PRIMARY KEY (vault_id, name)
        )`);
        db.exec(`INSERT INTO collab_docs_v2 (vault_id, name, state, source_updated_at, updated_at)
                 SELECT COALESCE(vault_id, 'primary'), name, state, source_updated_at, updated_at FROM collab_docs`);
        db.exec(`DROP TABLE collab_docs`);
        db.exec(`ALTER TABLE collab_docs_v2 RENAME TO collab_docs`);
      });
      rebuild();
    }
    db.prepare("INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run("collab_docs_pk_v2", "done");
  }
}
db.exec(`CREATE INDEX IF NOT EXISTS collab_docs_vault ON collab_docs(vault_id, name);`);

// Human collaboration command receipts (suggest-only enforcement, human-collab.ts).
// One row per (vault, note, actor, request id): the idempotency ledger for
// POST /api/collab/:id/commands. It lives HERE, not in the Y.Doc, because a
// document's Yjs state is rebuilt from the note on an external-edit reseed and
// would drop any receipt root — a retried request would then apply twice.
//   state = 'applied'  the change is in the IN-MEMORY document only; written in
//                      the same synchronous section as the Yjs mutation.
//           'durable'  the document state containing it was persisted (snapshot
//                      + vault); flipped in the same transaction as that store.
// An 'applied' row never outlives the in-memory document it describes: loading
// THAT document (same `doc_name`) drops them (the change was lost with the old
// instance), so a retry re-applies instead of claiming a change that never
// reached storage. Unconfirmed rows are scoped by `doc_name`, not by note: a
// federated note can be open under its space key and under its bare id at once,
// and one instance's load/store must not drop or confirm the other's commands.
const COLLAB_RECEIPTS_DDL = `
  CREATE TABLE IF NOT EXISTS collab_command_receipts (
    vault_id      TEXT NOT NULL,
    note_id       TEXT NOT NULL,
    doc_name      TEXT NOT NULL,          -- the collab document it was applied to (note id, vault::id, or a space key)
    actor         TEXT NOT NULL,          -- server-derived: user:<email> | capability:<id>
    request_id    TEXT NOT NULL,          -- client uuid
    command_hash  TEXT NOT NULL,          -- sha256 of the canonical command body
    kind          TEXT NOT NULL,
    result        TEXT NOT NULL,          -- JSON HumanCollabResult (ids only, no content)
    state         TEXT NOT NULL,          -- applied | durable
    created_at    INTEGER NOT NULL,
    durable_at    INTEGER,
    body_bytes    INTEGER NOT NULL DEFAULT 0, -- rendered-body growth this command caused (per-actor budget)
    comment_bytes INTEGER NOT NULL DEFAULT 0, -- comment data it added (per-actor budget)
    PRIMARY KEY (vault_id, note_id, actor, request_id)
  );
  CREATE INDEX IF NOT EXISTS collab_command_receipts_doc ON collab_command_receipts(doc_name, state);
  CREATE INDEX IF NOT EXISTS collab_command_receipts_age ON collab_command_receipts(created_at);
  CREATE INDEX IF NOT EXISTS collab_command_receipts_actor ON collab_command_receipts(vault_id, note_id, actor, created_at);
`;
/**
 * Create / migrate the receipts table. Receipts live at most ~24 h and an
 * upgrade restarts the server (every in-memory document is reloaded, which
 * forgets unconfirmed receipts anyway), so an older shape — the first two
 * pre-release commits had no `doc_name`, then no byte columns, and an index on
 * (vault_id, note_id, state) — is DROPPED and recreated rather than altered.
 * Losing a durable receipt cannot cause a second application: a command can
 * only apply when the document revision equals the one it was prepared
 * against, which its own effect changed. Exported for the migration test.
 */
export function migrateCollabReceipts(d: Database.Database): "created" | "current" | "recreated" {
  const cols = new Set((d.prepare("PRAGMA table_info(collab_command_receipts)").all() as Array<{ name: string }>).map((c) => c.name));
  if (cols.size === 0) {
    d.exec(COLLAB_RECEIPTS_DDL);
    return "created";
  }
  const want = ["doc_name", "body_bytes", "comment_bytes"];
  if (want.every((c) => cols.has(c))) {
    d.exec(COLLAB_RECEIPTS_DDL); // indexes are IF NOT EXISTS
    return "current";
  }
  d.transaction(() => {
    d.exec("DROP TABLE collab_command_receipts"); // drops its indexes with it
    d.exec(COLLAB_RECEIPTS_DDL);
  })();
  return "recreated";
}
migrateCollabReceipts(db);

// ── Runtime settings (owner-mutable kv) ──────────────────────────────────────
const selectSetting = db.prepare("SELECT value FROM settings WHERE key = ?");
const upsertSetting = db.prepare(
  "INSERT INTO settings (key, value) VALUES (@key, @value) ON CONFLICT(key) DO UPDATE SET value=@value",
);
function getSetting(key: string): string | null {
  return (selectSetting.get(key) as { value: string } | undefined)?.value ?? null;
}
function setSetting(key: string, value: string): void {
  upsertSetting.run({ key, value });
}

// Worker cursors (Phase 3): the incremental-sync resume token per (vault, kind),
// e.g. the Matrix /sync next_batch. Persisted in `settings` so a restart resumes.
export function getWorkerCursor(vaultId: string, kind: string): string | null {
  return getSetting(`cursor:${kind}:${vaultId}`);
}
export function setWorkerCursor(vaultId: string, kind: string, cursor: string): void {
  setSetting(`cursor:${kind}:${vaultId}`, cursor);
}

/** Reachability verification (reach.ts): raw JSON, validated by the caller. */
export function getReachSetting(): string | null {
  return getSetting("reach:v1");
}
export function setReachSetting(json: string): void {
  setSetting("reach:v1", json);
}

/** Interactive AI routing (parity A, local-ai.ts): raw JSON, validated by the caller. */
export function getAgentRoutingSetting(): string | null {
  return getSetting("agent-routing");
}
export function setAgentRoutingSetting(json: string): void {
  setSetting("agent-routing", json);
}

/**
 * Federation enablement is runtime-mutable so the owner can flip the bridge from
 * the UI (no .env edit / restart). Persisted in `settings`, defaulting to the
 * `FEDERATION_ENABLED` env flag when never set. Read straight from the row each
 * call (a 1-row prepared SELECT — the gate is per connection/action, not a hot
 * loop), so a toggle takes effect immediately and tests stay isolated (resetDb
 * clears the row → the env default returns). All the old `config.federationEnabled`
 * gates now call `getFederationEnabled()`.
 */
export function getFederationEnabled(): boolean {
  const stored = getSetting("federation_enabled");
  return stored === null ? config.federationEnabled : stored === "true";
}
export function setFederationEnabled(enabled: boolean): void {
  setSetting("federation_enabled", enabled ? "true" : "false");
}

// ── Added vaults (runtime registry; owner-managed via /acl/vaults) ───────────
// The ENV base (config.vaultRegistry) is immutable boot config; these rows are
// vaults the owner created/linked from the UI. Tokens are stored here and NEVER
// serialized to a client.
const insertVaultEntry = db.prepare(
  `INSERT INTO prism_vaults (id, label, url, vault, token, created_at)
   VALUES (@id, @label, @url, @vault, @token, @created_at)`,
);
const selectVaultEntries = db.prepare("SELECT * FROM prism_vaults ORDER BY created_at ASC");
const selectVaultEntry = db.prepare("SELECT * FROM prism_vaults WHERE id = ?");
const deleteVaultEntryStmt = db.prepare("DELETE FROM prism_vaults WHERE id = ?");
const updateVaultEntryTokenStmt = db.prepare("UPDATE prism_vaults SET token = ? WHERE id = ?");

const stripVaultRow = (r: VaultEntry & { created_at?: number }): VaultEntry => ({
  id: r.id,
  label: r.label,
  url: r.url,
  vault: r.vault,
  token: r.token,
});

export function addVaultEntry(e: VaultEntry): VaultEntry {
  insertVaultEntry.run({ ...e, created_at: Date.now() });
  return e;
}
export function listVaultEntries(): VaultEntry[] {
  return (selectVaultEntries.all() as Array<VaultEntry & { created_at: number }>).map(stripVaultRow);
}
export function getVaultEntry(id: string): VaultEntry | null {
  const row = selectVaultEntry.get(id) as (VaultEntry & { created_at: number }) | undefined;
  return row ? stripVaultRow(row) : null;
}
/** Replace an owner-ADDED vault's token (rotation). Env vaults aren't in this
 *  table, so this returns false for them. Never returns the token. */
export function updateVaultEntryToken(id: string, token: string): boolean {
  return updateVaultEntryTokenStmt.run(token, id).changes > 0;
}
export function removeVaultEntry(id: string): void {
  db.transaction(() => {
    deleteVaultEntryStmt.run(id);
    for (const table of ["canvas_assertions", "canvas_relations", "canvas_relation_sources", "canvas_relation_jobs", "canvas_relation_receipts", "canvas_relation_vaults"]) {
      db.prepare(`DELETE FROM ${table} WHERE vault_id=?`).run(id);
    }
  })();
}

/**
 * The full vault registry: the ENV base (config.vaultRegistry) followed by the
 * owner-added vaults from SQLite, deduped by id with the ENV entries WINNING
 * (so the env primary[0] always stays primary/active). This is the authoritative
 * registry read by GET /api/vaults and the owner passthrough.
 */
export function getVaultRegistry(): VaultEntry[] {
  const merged: VaultEntry[] = [...vaultRegistry];
  const seen = new Set(merged.map((v) => v.id));
  for (const e of listVaultEntries()) {
    if (seen.has(e.id)) continue; // env wins
    seen.add(e.id);
    merged.push(e);
  }
  return merged;
}

/**
 * Resolve a vault id against the MERGED registry. Unknown/absent id → the
 * primary (first env entry), so a stale/bogus `X-Prism-Vault` header degrades to
 * the default vault rather than erroring. Lives here (not config.ts) so it can
 * see db-added vaults without a config↔db import cycle.
 */
export function resolveVaultEntry(id?: string | null): VaultEntry {
  if (id) {
    const found = getVaultRegistry().find((v) => v.id === id);
    if (found) return found;
  }
  return vaultRegistry[0]!;
}

// ── Member-minted MCP tokens (audit registry) ────────────────────────────────
export interface McpTokenRow {
  jti: string;
  vault_id: string;
  email: string;
  scope: string;
  label: string | null;
  expires_at: number;
  created_at: number;
  revoked_at: number | null;
  /** The native device (device_tokens.id) whose token minted this, if any. */
  device_id?: string | null;
}

const insertMcpToken = db.prepare(
  `INSERT INTO mcp_tokens (jti, vault_id, email, scope, label, expires_at, created_at, device_id)
   VALUES (@jti, @vault_id, @email, @scope, @label, @expires_at, @created_at, @device_id)`,
);
const selectMcpTokensForVault = db.prepare("SELECT * FROM mcp_tokens WHERE vault_id = ? ORDER BY created_at DESC");
const selectMcpToken = db.prepare("SELECT * FROM mcp_tokens WHERE jti = ?");
const markMcpTokenRevoked = db.prepare("UPDATE mcp_tokens SET revoked_at = ? WHERE jti = ?");

export function recordMcpToken(row: Omit<McpTokenRow, "created_at" | "revoked_at"> & { label?: string | null }): void {
  // `label` is normalized explicitly rather than by spread-over-default: with
  // `{ label: null, ...row }` an optional property present-but-undefined wins the
  // spread and better-sqlite3 throws on binding undefined (and TS flags TS2783).
  insertMcpToken.run({ ...row, label: row.label ?? null, device_id: row.device_id ?? null, created_at: Date.now() });
}
/** Unrevoked MCP tokens minted through a given native device. */
export function liveMcpTokensForDevice(deviceId: string): McpTokenRow[] {
  return db.prepare("SELECT * FROM mcp_tokens WHERE device_id = ? AND revoked_at IS NULL").all(deviceId) as McpTokenRow[];
}
export function listMcpTokens(vaultId: string): McpTokenRow[] {
  return selectMcpTokensForVault.all(vaultId) as McpTokenRow[];
}
export function getMcpToken(jti: string): McpTokenRow | null {
  return (selectMcpToken.get(jti) as McpTokenRow | undefined) ?? null;
}
export function setMcpTokenRevoked(jti: string): void {
  markMcpTokenRevoked.run(Date.now(), jti);
}
/** Every unrevoked, unexpired member whole-vault token across all vaults (WP6.5). */
export function listActiveMcpTokens(now = Date.now()): McpTokenRow[] {
  return db.prepare("SELECT * FROM mcp_tokens WHERE revoked_at IS NULL AND expires_at > ? ORDER BY created_at DESC").all(now) as McpTokenRow[];
}
export function recordMcpTokenRevocation(r: { actor: string; jti: string; email: string; vault_id: string; outcome: "revoked" | "failed"; notified: boolean; error?: string | null }): void {
  db.prepare("INSERT INTO mcp_token_revocations (ts, actor, jti, email, vault_id, outcome, notified, error) VALUES (?,?,?,?,?,?,?,?)").run(
    Date.now(), r.actor, r.jti, r.email, r.vault_id, r.outcome, r.notified ? 1 : 0, r.error ?? null,
  );
}
export function markMcpRevocationNotified(jti: string): void {
  db.prepare("UPDATE mcp_token_revocations SET notified = 1 WHERE jti = ? AND outcome = 'revoked'").run(jti);
}
export function listMcpTokenRevocations(limit = 200): Array<{ ts: number; actor: string; jti: string; email: string; vault_id: string; outcome: string; notified: number; error: string | null }> {
  return db.prepare("SELECT ts, actor, jti, email, vault_id, outcome, notified, error FROM mcp_token_revocations ORDER BY id DESC LIMIT ?").all(limit) as never;
}

// ── Governance signature ledger (WP0.3) ──────────────────────────────────────
const upsertGovSig = db.prepare(
  `INSERT INTO governance_sig_ledger (vault_id, note_id, sig, updated_at) VALUES (?, ?, ?, ?)
   ON CONFLICT(vault_id, note_id) DO UPDATE SET sig = excluded.sig, updated_at = excluded.updated_at`,
);
const selectGovSig = db.prepare("SELECT sig FROM governance_sig_ledger WHERE vault_id = ? AND note_id = ?");

/** Record a governance note's CURRENT signature, or a tombstone (`null`) on delete. */
export function setLedgerSig(vaultId: string, noteId: string, sig: string | null): void {
  upsertGovSig.run(vaultId, noteId, sig, Date.now());
}
/** `undefined` = no row; `null` = tombstone; string = the current signature. */
export function getLedgerSig(vaultId: string, noteId: string): string | null | undefined {
  const row = selectGovSig.get(vaultId, noteId) as { sig: string | null } | undefined;
  return row ? row.sig : undefined;
}

// ── Vault mirrors (single-server vault-to-vault folder sync) ─────────────────
export type MirrorDeleteMode = "archive" | "delete" | "keep";

export interface VaultMirror {
  id: string;
  src_vault: string;
  src_prefix: string;
  dest_vault: string;
  dest_prefix: string;
  enabled: boolean;
  delete_mode: MirrorDeleteMode;
  created_by: string | null;
  created_at: number;
  last_run_at: number | null;
  last_result: string | null;
}

const insertMirror = db.prepare(
  `INSERT INTO vault_mirrors (id, src_vault, src_prefix, dest_vault, dest_prefix, enabled, delete_mode, created_by, created_at)
   VALUES (@id, @src_vault, @src_prefix, @dest_vault, @dest_prefix, @enabled, @delete_mode, @created_by, @created_at)`,
);
const selectMirrors = db.prepare("SELECT * FROM vault_mirrors ORDER BY created_at ASC");
const selectMirror = db.prepare("SELECT * FROM vault_mirrors WHERE id = ?");
const updateMirrorStmt = db.prepare("UPDATE vault_mirrors SET enabled = @enabled, delete_mode = @delete_mode WHERE id = @id");
const deleteMirrorStmt = db.prepare("DELETE FROM vault_mirrors WHERE id = ?");
const recordMirrorRunStmt = db.prepare("UPDATE vault_mirrors SET last_run_at = @at, last_result = @result WHERE id = @id");

type MirrorRow = Omit<VaultMirror, "enabled"> & { enabled: number };
const mirrorFromRow = (r: MirrorRow): VaultMirror => ({ ...r, enabled: !!r.enabled });

export function createVaultMirror(m: {
  src_vault: string;
  src_prefix: string;
  dest_vault: string;
  dest_prefix: string;
  delete_mode?: MirrorDeleteMode;
  created_by?: string | null;
}): VaultMirror {
  const id = randomUUID();
  insertMirror.run({
    id,
    src_vault: m.src_vault,
    src_prefix: m.src_prefix,
    dest_vault: m.dest_vault,
    dest_prefix: m.dest_prefix,
    enabled: 1,
    delete_mode: m.delete_mode ?? "archive",
    created_by: m.created_by ?? null,
    created_at: Date.now(),
  });
  return getVaultMirror(id)!;
}
export function listVaultMirrors(): VaultMirror[] {
  return (selectMirrors.all() as MirrorRow[]).map(mirrorFromRow);
}
export function getVaultMirror(id: string): VaultMirror | null {
  const row = selectMirror.get(id) as MirrorRow | undefined;
  return row ? mirrorFromRow(row) : null;
}
export function updateVaultMirror(id: string, patch: { enabled?: boolean; delete_mode?: MirrorDeleteMode }): VaultMirror | null {
  const cur = getVaultMirror(id);
  if (!cur) return null;
  updateMirrorStmt.run({
    id,
    enabled: (patch.enabled ?? cur.enabled) ? 1 : 0,
    delete_mode: patch.delete_mode ?? cur.delete_mode,
  });
  return getVaultMirror(id);
}
export function removeVaultMirror(id: string): void {
  deleteMirrorStmt.run(id);
}
const deleteMirrorsForVaultStmt = db.prepare("DELETE FROM vault_mirrors WHERE src_vault = ? OR dest_vault = ?");
/** Drop every mirror referencing a vault (called when the vault leaves the
 *  registry). CRITICAL: an orphaned mirror would silently retarget the PRIMARY
 *  vault via resolveVaultEntry's fallback — its delete-verify would then 404 on
 *  every copy and mass-archive/delete the destination. Returns rows removed. */
export function removeVaultMirrorsForVault(vaultId: string): number {
  return deleteMirrorsForVaultStmt.run(vaultId, vaultId).changes;
}
export function recordMirrorRun(id: string, result: unknown): void {
  recordMirrorRunStmt.run({ id, at: Date.now(), result: JSON.stringify(result) });
}

// ── Workspaces (one server, many workspaces) ─────────────────────────────────
/** The id of the implicit default workspace: every vault not explicitly assigned
 *  belongs to it, so a single-workspace deploy is unchanged. */
export const DEFAULT_WORKSPACE_ID = "default";

export interface WorkspaceRow {
  id: string;
  name: string;
  hostname: string | null;
  created_at: number;
}

const insertWorkspace = db.prepare(
  `INSERT INTO workspaces (id, name, hostname, created_at) VALUES (@id, @name, @hostname, @created_at)
   ON CONFLICT(id) DO UPDATE SET name = @name, hostname = @hostname`,
);
const selectWorkspaces = db.prepare("SELECT id, name, hostname, created_at FROM workspaces ORDER BY created_at ASC");
const selectWorkspace = db.prepare("SELECT id, name, hostname, created_at FROM workspaces WHERE id = ?");
const selectWorkspaceByHost = db.prepare("SELECT id, name, hostname, created_at FROM workspaces WHERE hostname = ? COLLATE NOCASE");
const deleteWorkspaceStmt = db.prepare("DELETE FROM workspaces WHERE id = ?");
const upsertVaultWorkspace = db.prepare(
  `INSERT INTO vault_workspaces (vault_id, workspace_id) VALUES (?, ?)
   ON CONFLICT(vault_id) DO UPDATE SET workspace_id = excluded.workspace_id`,
);
const selectVaultWorkspace = db.prepare("SELECT workspace_id FROM vault_workspaces WHERE vault_id = ?");
const selectVaultsForWorkspace = db.prepare("SELECT vault_id FROM vault_workspaces WHERE workspace_id = ?");
const deleteVaultWorkspacesFor = db.prepare("DELETE FROM vault_workspaces WHERE workspace_id = ?");

/** Ensure the implicit default workspace exists (idempotent, run at boot). */
export function ensureDefaultWorkspace(): void {
  if (!selectWorkspace.get(DEFAULT_WORKSPACE_ID)) {
    insertWorkspace.run({ id: DEFAULT_WORKSPACE_ID, name: "Default", hostname: null, created_at: now() });
  }
}

export function listWorkspaces(): WorkspaceRow[] {
  return selectWorkspaces.all() as WorkspaceRow[];
}
export function getWorkspace(id: string): WorkspaceRow | null {
  return (selectWorkspace.get(id) as WorkspaceRow | undefined) ?? null;
}
export function createWorkspace(w: { id: string; name: string; hostname?: string | null }): WorkspaceRow {
  insertWorkspace.run({ id: w.id, name: w.name, hostname: w.hostname ?? null, created_at: now() });
  return getWorkspace(w.id)!;
}
export function updateWorkspace(id: string, patch: { name?: string; hostname?: string | null }): void {
  const cur = getWorkspace(id);
  if (!cur) return;
  insertWorkspace.run({
    id,
    name: patch.name ?? cur.name,
    hostname: patch.hostname !== undefined ? patch.hostname : cur.hostname,
    created_at: cur.created_at,
  });
}
export function deleteWorkspace(id: string): void {
  if (id === DEFAULT_WORKSPACE_ID) return; // the default workspace is permanent
  deleteVaultWorkspacesFor.run(id); // its vaults fall back to 'default'
  deleteWorkspaceStmt.run(id);
}

/** Which workspace a vault belongs to (unassigned → the default workspace). */
export function workspaceForVault(vaultId: string): string {
  const row = selectVaultWorkspace.get(vaultId) as { workspace_id: string } | undefined;
  return row?.workspace_id ?? DEFAULT_WORKSPACE_ID;
}
/** Vault ids explicitly assigned to a workspace, PLUS (for the default workspace)
 *  every registry vault with no explicit assignment. */
export function vaultsForWorkspace(workspaceId: string): string[] {
  const explicit = (selectVaultsForWorkspace.all(workspaceId) as Array<{ vault_id: string }>).map((r) => r.vault_id);
  if (workspaceId !== DEFAULT_WORKSPACE_ID) return explicit;
  const assigned = new Set((db.prepare("SELECT vault_id FROM vault_workspaces").all() as Array<{ vault_id: string }>).map((r) => r.vault_id));
  const unassigned = getVaultRegistry().map((v) => v.id).filter((id) => !assigned.has(id));
  return [...new Set([...explicit, ...unassigned])];
}
export function assignVaultToWorkspace(vaultId: string, workspaceId: string): void {
  upsertVaultWorkspace.run(vaultId, workspaceId);
}
/** Resolve a workspace by the request Host header's hostname (exact match on the
 *  configured subdomain). Null when no workspace claims that host. */
export function workspaceForHostname(hostname: string): WorkspaceRow | null {
  if (!hostname) return null;
  return (selectWorkspaceByHost.get(hostname) as WorkspaceRow | undefined) ?? null;
}

/**
 * Resolve the ACTIVE workspace for a request. Order: an explicit
 * `X-Prism-Workspace` header (the owner's admin switcher) wins; else the request
 * Host's subdomain matched against a workspace's configured hostname (how a
 * subdomain serves its own workspace); else the default workspace. Unknown
 * ids/hosts degrade to 'default', so the pre-workspace behavior is unchanged.
 */
export function resolveWorkspaceId(opts: { workspaceHeader?: string | null; hostHeader?: string | null }): string {
  const wh = opts.workspaceHeader?.trim();
  if (wh && getWorkspace(wh)) return wh;
  const host = (opts.hostHeader ?? "").split(":")[0]!.trim().toLowerCase();
  if (host) {
    const w = workspaceForHostname(host);
    if (w) return w.id;
  }
  return DEFAULT_WORKSPACE_ID;
}
// NOTE: ensureDefaultWorkspace() is invoked at the END of this module (after the
// `now` helper it uses is initialized) — a module-load call here would hit a
// temporal-dead-zone ReferenceError on `now`.

export type SubjectType = "user" | "link" | "anyone" | "peer";
// "path" is used ONLY as a publication's resource_type (publish-by-directory);
// it is never a grant resource_type (path publications are guarded by the
// path-membership predicate, not by grants — see routes/publish.ts).
// "vault" is a whole-workspace grant (resource = the vault_id): broad access to
// every note in the vault, distinct from the management RIGHTS a role confers.
export type ResourceType = "note" | "tag" | "space" | "path" | "vault" | "page";

export interface Grant {
  id: string;
  /** The vault (tenant) this grant belongs to. Defaults to 'primary' so a
   *  single-vault deploy is unchanged; multi-tenant callers pass the active vault. */
  vault_id: string;
  subject_type: SubjectType;
  subject: string;
  resource_type: ResourceType;
  resource: string;
  level: Level;
  created_by: string | null;
  created_at: number;
  /** Epoch-ms expiry; NULL = never. Currently honored for peer grants (4.3). */
  expires_at: number | null;
  /**
   * Explicit capability list (P1), stored as JSON text. NULL/absent = derive from
   * `level` (the pre-caps behavior of every existing grant). Optional in the TYPE
   * so a plain `{...level}` grant literal stays valid; the db always materializes
   * it (null or a parsed array).
   */
  caps?: Cap[] | null;
}

export interface Session {
  id: string;
  email: string;
  created_at: number;
  expires_at: number;
}

const now = () => Date.now();

// ---- sessions ----
// The cookie value is a bearer secret, so the table stores only its SHA-256
// (`h:<hex>`): a process that can read this database file cannot replay a
// signed-in session (one door, 2026-10-15 — an agent reading prism-server.db
// must not be able to decide approvals). Rows written before this change hold the
// raw id; the first read of such a session rewrites it to the hashed form, so
// existing sign-ins keep working and the plaintext disappears as they are used.
const sessionKey = (id: string): string => "h:" + createHash("sha256").update(id, "utf8").digest("hex");
const insertSession = db.prepare(
  "INSERT INTO sessions (id, email, created_at, expires_at) VALUES (?, ?, ?, ?)",
);
const selectSession = db.prepare("SELECT * FROM sessions WHERE id = ?");
const deleteSession = db.prepare("DELETE FROM sessions WHERE id = ?");
const rehashSession = db.prepare("UPDATE OR IGNORE sessions SET id = ? WHERE id = ?");

/**
 * Rewrite every legacy plaintext session row to its hashed key (review R2-1: not only on
 * next use — a dormant row is still a replayable cookie for whoever reads this file).
 * Idempotent; runs once when this module loads.
 */
export function rehashLegacySessions(): number {
  const rows = db.prepare("SELECT id FROM sessions WHERE id NOT LIKE 'h:%'").all() as Array<{ id: string }>;
  const tx = db.transaction(() => {
    for (const r of rows) {
      rehashSession.run(sessionKey(r.id), r.id);
      deleteSession.run(r.id); // a duplicate the UPDATE OR IGNORE skipped
    }
  });
  tx();
  return rows.length;
}
rehashLegacySessions();

export function createSession(id: string, email: string, ttlMs: number): void {
  insertSession.run(sessionKey(id), email, now(), now() + ttlMs);
}
export function getSession(id: string): Session | null {
  const key = sessionKey(id);
  let s = selectSession.get(key) as Session | undefined;
  if (!s && !id.startsWith("h:")) {
    // Legacy plaintext row: migrate it on first use.
    const legacy = selectSession.get(id) as Session | undefined;
    if (legacy) {
      rehashSession.run(key, id);
      deleteSession.run(id);
      s = { ...legacy, id: key };
    }
  }
  if (!s) return null;
  if (s.expires_at < now()) {
    deleteSession.run(key);
    return null;
  }
  return s;
}
export function destroySession(id: string): void {
  const a = deleteSession.run(sessionKey(id)).changes;
  const b = id.startsWith("h:") ? 0 : deleteSession.run(id).changes;
  if (a || b) notifyAccessChanged();
}

// ---- device tokens (WP2.1 native sign-in; see auth/device.ts) ----
export interface DeviceTokenRow {
  id: string;
  token_hash: string;
  email: string;
  label: string | null;
  client_id: string;
  created_at: number;
  last_seen_at: number | null;
  expires_at: number;
  max_expires_at: number;
  revoked_at: number | null;
}
export interface DeviceAuthCodeRow {
  code_hash: string;
  email: string;
  client_id: string;
  code_challenge: string;
  redirect_uri: string;
  label: string | null;
  created_at: number;
  expires_at: number;
  used_at: number | null;
  device_id: string | null;
}
export interface DeviceAuthRequestRow {
  id: string;
  client_id: string;
  redirect_uri: string;
  code_challenge: string;
  state: string | null;
  label: string | null;
  created_at: number;
  expires_at: number;
}

export function insertDeviceToken(r: Omit<DeviceTokenRow, "last_seen_at" | "revoked_at">): void {
  db.prepare(
    `INSERT INTO device_tokens (id, token_hash, email, label, client_id, created_at, last_seen_at, expires_at, max_expires_at, revoked_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)`,
  ).run(r.id, r.token_hash, r.email, r.label, r.client_id, r.created_at, r.created_at, r.expires_at, r.max_expires_at);
  db.prepare(
    `INSERT INTO device_account_history (email, first_device_at, last_live_until, last_end_via) VALUES (?, ?, ?, NULL)
     ON CONFLICT(email) DO UPDATE SET last_end_via = NULL`,
  ).run(r.email, r.created_at, r.created_at);
}
export function getDeviceTokenByHash(hash: string): DeviceTokenRow | null {
  return (db.prepare("SELECT * FROM device_tokens WHERE token_hash = ?").get(hash) as DeviceTokenRow | undefined) ?? null;
}
export function getDeviceToken(id: string): DeviceTokenRow | null {
  return (db.prepare("SELECT * FROM device_tokens WHERE id = ?").get(id) as DeviceTokenRow | undefined) ?? null;
}
export function touchDeviceToken(id: string, lastSeen: number, expiresAt: number): void {
  db.prepare("UPDATE device_tokens SET last_seen_at = ?, expires_at = ? WHERE id = ? AND revoked_at IS NULL").run(lastSeen, expiresAt, id);
}
export function revokeDeviceTokenRow(id: string, via: string = "device"): boolean {
  const t = now();
  const changed = db.prepare("UPDATE device_tokens SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL").run(t, id).changes > 0;
  if (changed) {
    const row = getDeviceToken(id);
    if (row) db.prepare("UPDATE device_account_history SET last_end_via = ?, last_live_until = MAX(last_live_until, ?) WHERE email = ?").run(via, t, row.email);
    notifyAccessChanged();
  }
  return changed;
}

/** 24 h after the last device stopped being live, first-device sign-in may reopen. */
export const DEVICE_BOOTSTRAP_COOLDOWN_MS = 24 * 60 * 60_000;
/**
 * May this account sign a device in WITHOUT an existing device's approval (review C1)?
 * Only if it has never had a device, or its last device stopped being live more than
 * 24 h ago and that end was a device self-revoke or a natural expiry. Any other recorded
 * end (`last_end_via` of 'session', 'token' or 'replay') keeps the door shut (R4 M-d);
 * `insertDeviceToken` clears the latch, since a new device needs approval or open bootstrap.
 */
export function deviceBootstrapOpen(email: string): boolean {
  const t = now();
  if (listLiveDeviceTokens(email).length > 0) return false;
  const h = db.prepare("SELECT last_live_until, last_end_via FROM device_account_history WHERE email = ?").get(email) as { last_live_until: number; last_end_via: string | null } | undefined;
  // When each past device stopped being live: revoked, or its (idle/absolute) expiry.
  const r = db.prepare("SELECT COUNT(*) AS n, MAX(COALESCE(revoked_at, MIN(expires_at, max_expires_at))) AS ended FROM device_tokens WHERE email = ?").get(email) as { n: number; ended: number | null };
  if (!h && !r.n) return true; // this account never had a device: bootstrap
  // Only an end triggered by a DEVICE credential (or a natural expiry) starts the 24 h clock;
  // a session, a bare token presentation or a used-code replay never does (R4 M-d).
  if (h?.last_end_via && h.last_end_via !== "device") return false;
  const ended = Math.max(r.ended ?? 0, h?.last_live_until ?? 0);
  return t - ended >= DEVICE_BOOTSTRAP_COOLDOWN_MS;
}
/** Was this app ever signed in on this account (live, revoked or expired)? */
export function everHadDevice(email: string, clientId: string): boolean {
  return !!db.prepare("SELECT 1 FROM device_tokens WHERE email = ? AND client_id = ? LIMIT 1").get(email, clientId);
}
/** Live (unrevoked, unexpired) devices — for one user, or every user when email is null. */
export function listLiveDeviceTokens(email: string | null): DeviceTokenRow[] {
  const t = now();
  return (
    email === null
      ? db.prepare("SELECT * FROM device_tokens WHERE revoked_at IS NULL AND expires_at > ? ORDER BY created_at DESC").all(t)
      : db.prepare("SELECT * FROM device_tokens WHERE email = ? AND revoked_at IS NULL AND expires_at > ? ORDER BY created_at DESC").all(email, t)
  ) as DeviceTokenRow[];
}

export function insertDeviceAuthCode(r: Omit<DeviceAuthCodeRow, "used_at" | "device_id">): void {
  db.prepare("DELETE FROM device_auth_codes WHERE expires_at < ?").run(now() - 60 * 60_000);
  db.prepare(
    `INSERT INTO device_auth_codes (code_hash, email, client_id, code_challenge, redirect_uri, label, created_at, expires_at, used_at, device_id)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL)`,
  ).run(r.code_hash, r.email, r.client_id, r.code_challenge, r.redirect_uri, r.label, r.created_at, r.expires_at);
}
export function getDeviceAuthCode(hash: string): DeviceAuthCodeRow | null {
  return (db.prepare("SELECT * FROM device_auth_codes WHERE code_hash = ?").get(hash) as DeviceAuthCodeRow | undefined) ?? null;
}
/** Atomically claim an unused, unexpired code. False = already used / expired / unknown. */
export function claimDeviceAuthCode(hash: string): boolean {
  const t = now();
  return (
    db.prepare("UPDATE device_auth_codes SET used_at = ? WHERE code_hash = ? AND used_at IS NULL AND expires_at > ?").run(t, hash, t)
      .changes === 1
  );
}
export function setDeviceAuthCodeDevice(hash: string, deviceId: string): void {
  db.prepare("UPDATE device_auth_codes SET device_id = ? WHERE code_hash = ?").run(deviceId, hash);
}
/**
 * Claim an unused, unexpired code AND record the device it minted, in ONE statement: there is
 * never a moment where the code reads "used" without naming its device (a replay in that
 * moment would have nothing to revoke). Run inside the mint's transaction (issueDeviceTokenClaimed).
 */
export function claimDeviceAuthCodeFor(hash: string, deviceId: string): boolean {
  const t = now();
  return (
    db.prepare("UPDATE device_auth_codes SET used_at = ?, device_id = ? WHERE code_hash = ? AND used_at IS NULL AND expires_at > ?").run(t, deviceId, hash, t)
      .changes === 1
  );
}

export function insertDeviceAuthRequest(r: DeviceAuthRequestRow): void {
  db.prepare("DELETE FROM device_auth_requests WHERE expires_at < ?").run(now());
  db.prepare(
    `INSERT INTO device_auth_requests (id, client_id, redirect_uri, code_challenge, state, label, created_at, expires_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(r.id, r.client_id, r.redirect_uri, r.code_challenge, r.state, r.label, r.created_at, r.expires_at);
}
export function getDeviceAuthRequest(id: string): DeviceAuthRequestRow | null {
  const r = db.prepare("SELECT * FROM device_auth_requests WHERE id = ?").get(id) as DeviceAuthRequestRow | undefined;
  if (!r || r.expires_at < now()) return null;
  return r;
}
export function deleteDeviceAuthRequest(id: string): void {
  db.prepare("DELETE FROM device_auth_requests WHERE id = ?").run(id);
}

// ---- users ----
const upsertUserStmt = db.prepare(
  "INSERT INTO users (email, name, created_at) VALUES (?, ?, ?) ON CONFLICT(email) DO NOTHING",
);
export function ensureUser(email: string, name?: string): void {
  upsertUserStmt.run(email, name ?? null, now());
}

export interface UserRow {
  email: string;
  name: string | null;
  password_hash: string | null;
  avatar: string | null;
  created_at: number;
}
const selectUser = db.prepare("SELECT email, name, password_hash, avatar, created_at FROM users WHERE email = ?");
export function getUser(email: string): UserRow | null {
  return (selectUser.get(email) as UserRow | undefined) ?? null;
}

const updateProfileName = db.prepare("UPDATE users SET name = ? WHERE email = ?");
const updateProfileAvatar = db.prepare("UPDATE users SET avatar = ? WHERE email = ?");
/** Update a user's own profile: display name and/or avatar (only the provided
 *  fields). Email is the account identity (primary key) and is not changed here. */
export function setUserProfile(email: string, patch: { name?: string; avatar?: string | null }): void {
  ensureUser(email);
  if (patch.name !== undefined) updateProfileName.run(patch.name, email);
  if (patch.avatar !== undefined) updateProfileAvatar.run(patch.avatar, email);
}
/** Does this person hold a role or a grant in any vault other than `vaultId`? */
export function hasAccessOutsideVault(email: string, vaultId: string): boolean {
  return !!db
    .prepare(
      `SELECT 1 FROM memberships WHERE email = @email AND vault_id <> @vaultId
       UNION ALL SELECT 1 FROM grants WHERE subject_type = 'user' AND subject = @email AND vault_id <> @vaultId LIMIT 1`,
    )
    .get({ email, vaultId });
}

export function hasAccount(email: string): boolean {
  const u = getUser(email);
  return !!u && !!u.password_hash;
}

const insertAccount = db.prepare(
  `INSERT INTO users (email, name, password_hash, created_at) VALUES (@email, @name, @password_hash, @created_at)
   ON CONFLICT(email) DO UPDATE SET name = @name, password_hash = @password_hash`,
);
/** Create or update an account with a password (used by register + owner bootstrap). */
export function setAccount(email: string, name: string, passwordHash: string): void {
  insertAccount.run({ email, name, password_hash: passwordHash, created_at: now() });
}

const updatePassword = db.prepare("UPDATE users SET password_hash = ? WHERE email = ?");
export function setUserPassword(email: string, passwordHash: string): void {
  ensureUser(email);
  updatePassword.run(passwordHash, email);
}

// ---- invites (owner-issued; gate registration to invited emails) ----
export interface Invite {
  token_hash: string;
  email: string;
  name: string | null;
  created_by: string | null;
  created_at: number;
  expires_at: number;
  accepted_at: number | null;
}
const insertInvite = db.prepare(
  `INSERT INTO invites (token_hash, email, name, created_by, created_at, expires_at)
   VALUES (@token_hash, @email, @name, @created_by, @created_at, @expires_at)`,
);
const selectInvite = db.prepare("SELECT * FROM invites WHERE token_hash = ?");
const markInviteAccepted = db.prepare("UPDATE invites SET accepted_at = ? WHERE token_hash = ?");
const selectPendingInviteByEmail = db.prepare(
  "SELECT * FROM invites WHERE email = ? AND accepted_at IS NULL AND expires_at > ? ORDER BY created_at DESC LIMIT 1",
);

export function storeInvite(tokenHash: string, email: string, name: string | null, createdBy: string, ttlMs: number): void {
  insertInvite.run({
    token_hash: tokenHash,
    email,
    name,
    created_by: createdBy,
    created_at: now(),
    expires_at: now() + ttlMs,
  });
}
/** Look up a still-valid invite by its token hash (does not consume it). */
export function getValidInvite(tokenHash: string): Invite | null {
  const row = selectInvite.get(tokenHash) as Invite | undefined;
  if (!row || row.accepted_at || row.expires_at < now()) return null;
  return row;
}
export function acceptInvite(tokenHash: string): void {
  markInviteAccepted.run(now(), tokenHash);
}
export function pendingInviteForEmail(email: string): Invite | null {
  return (selectPendingInviteByEmail.get(email, now()) as Invite | undefined) ?? null;
}

// ---- magic links ----
const insertMagic = db.prepare(
  "INSERT INTO magic_links (token_hash, email, created_at, expires_at) VALUES (?, ?, ?, ?)",
);
const selectMagic = db.prepare("SELECT * FROM magic_links WHERE token_hash = ?");
const markMagicUsed = db.prepare("UPDATE magic_links SET used_at = ? WHERE token_hash = ?");

export function storeMagicLink(tokenHash: string, email: string, ttlMs: number): void {
  insertMagic.run(tokenHash, email, now(), now() + ttlMs);
}
export function consumeMagicLink(tokenHash: string): string | null {
  const row = selectMagic.get(tokenHash) as
    | { email: string; expires_at: number; used_at: number | null }
    | undefined;
  if (!row || row.used_at || row.expires_at < now()) return null;
  markMagicUsed.run(now(), tokenHash);
  return row.email;
}

// ---- grants ----
// Grant input: vault_id is OPTIONAL (defaults to 'primary') so every existing
// single-vault call site is unchanged; multi-tenant callers pass the active vault.
type GrantInput = Omit<Grant, "id" | "created_at" | "vault_id" | "expires_at"> & {
  id?: string;
  vault_id?: string;
  expires_at?: number | null;
};

const insertGrant = db.prepare(
  `INSERT INTO grants (id, vault_id, subject_type, subject, resource_type, resource, level, created_by, created_at, expires_at, caps)
   VALUES (@id, @vault_id, @subject_type, @subject, @resource_type, @resource, @level, @created_by, @created_at, @expires_at, @caps)`,
);

// ── caps (P1) at the db boundary ─────────────────────────────────────────────
// Stored as JSON text; every read goes through `hydrate`, which is DEFENSIVE:
// unparseable text, a non-array, or an array with no known cap names all read
// back as null (= "derive from level"), so a corrupt/hand-edited row degrades to
// the pre-caps behavior instead of throwing or granting something unknown.
function parseCaps(raw: unknown): Cap[] | null {
  if (typeof raw !== "string" || !raw) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!Array.isArray(parsed)) return null;
  const caps = [...new Set(parsed.filter(isCap))];
  return caps.length ? caps : null;
}
/** Canonical caps for storage: known names only, deduped; empty → null. */
const normalizeCaps = (caps: Cap[] | null | undefined): Cap[] | null => {
  if (!caps) return null;
  const clean = [...new Set(caps.filter(isCap))];
  return clean.length ? clean : null;
};
const serializeCaps = (caps: Cap[] | null | undefined): string | null => {
  const clean = normalizeCaps(caps);
  return clean ? JSON.stringify(clean) : null;
};
/** Turn a raw grants row into a Grant (caps JSON text → Cap[] | null). */
const hydrate = (row: unknown): Grant => {
  const r = row as Grant & { caps?: unknown };
  return { ...r, caps: parseCaps(r.caps) };
};
const hydrateAll = (rows: unknown[]): Grant[] => rows.map(hydrate);
// User grants are scoped to the active vault: a member of vault A must not pick up
// their (or an "anyone") grant from vault B. (anyone grants are per-vault too.)
// EXPIRY (P2): an expired grant must not authorize anything. Peer grants have
// filtered on this since 4.3; the user path did not, which was harmless only
// because nothing wrote `expires_at` on a user grant. Governance memberships DO
// (a term-limited role compiles to an expiring grant), so an unfiltered read here
// would keep a recalled steward's access alive forever. NULL still means never.
const selectGrantsByUser = db.prepare(
  "SELECT * FROM grants WHERE vault_id = ? AND ((subject_type = 'user' AND subject = ?) OR subject_type = 'anyone')" +
    " AND (expires_at IS NULL OR expires_at > ?)",
);
const selectGrantsByCapability = db.prepare(
  "SELECT * FROM grants WHERE subject_type = 'link' AND subject = ?",
);
const selectGrantsByResource = db.prepare(
  "SELECT * FROM grants WHERE vault_id = ? AND resource_type = ? AND resource = ?",
);
const deleteGrantStmt = db.prepare("DELETE FROM grants WHERE id = ?");

export function addGrant(g: GrantInput): Grant {
  // COHERENCE RULE (P1): when a grant carries explicit caps, its `level` is
  // DERIVED, never taken from the caller — a caps grant and its ladder projection
  // can therefore never disagree, so level-based consumers (collab, the older
  // routes) see a correct, never-inflated view of it.
  const caps = normalizeCaps(g.caps);
  const row: Grant = {
    ...g,
    vault_id: g.vault_id ?? "primary",
    id: g.id ?? randomUUID(),
    created_at: now(),
    expires_at: g.expires_at ?? null,
    caps,
    level: caps ? levelForCaps(caps) : g.level,
  };
  insertGrant.run({ ...row, caps: serializeCaps(caps) });
  return row;
}
/** Grants for a signed-in user IN a vault (their own + any "anyone-with-link"
 *  grants in that vault). Defaults to the primary vault for single-vault callers. */
export function grantsForUser(email: string, vaultId = "primary"): Grant[] {
  return hydrateAll(selectGrantsByUser.all(vaultId, email, now()));
}
/** Grants attached to a specific capability link (each carries its own vault_id;
 *  a link is bound to one resource in one vault). */
export function grantsForCapability(capabilityId: string): Grant[] {
  return hydrateAll(selectGrantsByCapability.all(capabilityId));
}
export function grantsForResource(type: ResourceType, resource: string, vaultId = "primary"): Grant[] {
  return hydrateAll(selectGrantsByResource.all(vaultId, type, resource));
}
/** The distinct vault_ids where this user holds ≥1 direct grant — a guest
 *  invited to a workspace (via /acl people-sharing) has grants but no membership
 *  row, yet should still see that one workspace in their switcher (Phase 1.5). */
const selectGrantVaultsByUser = db.prepare(
  "SELECT DISTINCT vault_id FROM grants WHERE subject_type = 'user' AND subject = ?",
);
export function vaultIdsWithGrantsForUser(email: string): string[] {
  return (selectGrantVaultsByUser.all(email.toLowerCase()) as Array<{ vault_id: string }>).map((r) => r.vault_id);
}
export function removeGrant(id: string): void {
  const grant = getGrantById(id);
  if (deleteGrantStmt.run(id).changes) notifyAccessChanged(grant?.vault_id);
}

// ── governance-materialized grants (P2) ──────────────────────────────────────
// The constitution compiles to ORDINARY grant rows, marked by a `created_by` of
// "governance:<roleId>". That prefix is the whole contract: the reconciler owns
// exactly these rows and never touches any other, so a grant a human made by hand
// survives every reconcile — including one that revokes everything governance
// granted. Expired rows are INCLUDED: the reconciler must be able to see and
// clean up what it wrote, even after it stopped applying.
const selectGovernanceGrants = db.prepare(
  "SELECT * FROM grants WHERE vault_id = ? AND created_by LIKE 'governance:%'",
);
export function listGovernanceGrants(vaultId = "primary"): Grant[] {
  return hydrateAll(selectGovernanceGrants.all(vaultId));
}
// ── grants audit (Phase 2.2): list every grant in a vault, and fetch one by id
// (so a revoke can be scoped to the admin's OWN vault — no cross-vault deletes).
const selectGrantsByVault = db.prepare("SELECT * FROM grants WHERE vault_id = ? ORDER BY created_at DESC");
const selectGrantById = db.prepare("SELECT * FROM grants WHERE id = ?");
export function listGrantsForVault(vaultId: string): Grant[] {
  return hydrateAll(selectGrantsByVault.all(vaultId));
}
export function getGrantById(id: string): Grant | null {
  const row = selectGrantById.get(id);
  return row ? hydrate(row) : null;
}

const selectGrantBySubjectResource = db.prepare(
  `SELECT * FROM grants WHERE vault_id = ? AND subject_type = ? AND subject = ? AND resource_type = ? AND resource = ?`,
);
// The same lookup for a HAND-MADE grant: rows the governance reconciler owns
// (`created_by` "governance:<roleId>") are not candidates. A share, an access-request
// approval or a removal must never rewrite or delete a grant the constitution
// compiled — that row is the reconciler's alone (it re-derives it on its next pass,
// so a hand edit used to change someone's governed access for up to five minutes,
// and a lower hand share silently LOWERED it). The two rows simply union.
const selectHandGrantBySubjectResource = db.prepare(
  `SELECT * FROM grants WHERE vault_id = ? AND subject_type = ? AND subject = ? AND resource_type = ? AND resource = ?
     AND (created_by IS NULL OR created_by NOT LIKE 'governance:%')`,
);
const updateGrantLevel = db.prepare("UPDATE grants SET level = ?, expires_at = ?, caps = ? WHERE id = ?");

/** Insert or, if a grant for the same (vault, subject, resource) exists, update
 *  its level (and expiry — re-granting refreshes/clears the TTL, and likewise
 *  replaces/clears the caps list: a re-grant states the access in full).
 *
 *  COHERENCE RULE (P1): if caps are supplied, the stored `level` is
 *  `levelForCaps(caps)` — computed HERE, so no caller can desynchronize the two
 *  columns. A caps-less upsert is byte-identical to the pre-caps behavior. */
export function upsertGrant(g: GrantInput): Grant {
  const vaultId = g.vault_id ?? "primary";
  const governed = !!g.created_by?.startsWith("governance:");
  const existingRow = (governed ? selectGrantBySubjectResource : selectHandGrantBySubjectResource).get(
    vaultId,
    g.subject_type,
    g.subject,
    g.resource_type,
    g.resource,
  );
  if (existingRow) {
    const existing = hydrate(existingRow);
    const expires_at = g.expires_at ?? null;
    const caps = normalizeCaps(g.caps);
    const level = caps ? levelForCaps(caps) : g.level;
    updateGrantLevel.run(level, expires_at, serializeCaps(caps), existing.id);
    notifyAccessChanged(vaultId);
    return { ...existing, level, expires_at, caps };
  }
  return addGrant(g);
}

// Hand-made grants only: removing a person's share never deletes what governance
// compiled for them (see selectHandGrantBySubjectResource).
const deleteGrantBySubjectResourceStmt = db.prepare(
  `DELETE FROM grants WHERE vault_id = ? AND subject_type = ? AND subject = ? AND resource_type = ? AND resource = ?
     AND (created_by IS NULL OR created_by NOT LIKE 'governance:%')`,
);
export function removeGrantBySubjectResource(
  subjectType: SubjectType,
  subject: string,
  resourceType: ResourceType,
  resource: string,
  vaultId = "primary",
): void {
  if (deleteGrantBySubjectResourceStmt.run(vaultId, subjectType, subject, resourceType, resource).changes) notifyAccessChanged(vaultId);
}

// ── Memberships (Phase 1 multi-tenancy) ──────────────────────────────────────
export interface MembershipRow {
  vault_id: string;
  email: string;
  role: string; // 'owner' | 'admin' | 'member' | 'guest' (validated by roles.ts)
  created_at: number;
}
const upsertMembershipStmt = db.prepare(
  `INSERT INTO memberships (vault_id, email, role, created_by, created_at)
   VALUES (@vault_id, @email, @role, @created_by, @created_at)
   ON CONFLICT(vault_id, email) DO UPDATE SET role = @role`,
);
const selectMembershipRole = db.prepare("SELECT role FROM memberships WHERE vault_id = ? AND email = ?");
const selectMembershipsByVault = db.prepare(
  "SELECT vault_id, email, role, created_at FROM memberships WHERE vault_id = ? ORDER BY created_at",
);
const selectMembershipsByUser = db.prepare(
  "SELECT vault_id, email, role, created_at FROM memberships WHERE email = ?",
);
const deleteMembershipStmt = db.prepare("DELETE FROM memberships WHERE vault_id = ? AND email = ?");

/** The raw membership role string for (email, vault), or null if not a member.
 *  roles.ts `workspaceRole` wraps this with the OWNER_EMAIL bootstrap fallback. */
export function getMembershipRole(email: string, vaultId: string): string | null {
  return (selectMembershipRole.get(vaultId, email) as { role: string } | undefined)?.role ?? null;
}
export function setMembership(vaultId: string, email: string, role: string, createdBy: string | null): void {
  ensureUser(email);
  upsertMembershipStmt.run({ vault_id: vaultId, email, role, created_by: createdBy, created_at: now() });
  notifyAccessChanged(vaultId);
}
export function removeMembership(vaultId: string, email: string): void {
  if (deleteMembershipStmt.run(vaultId, email).changes) notifyAccessChanged(vaultId);
}
export function listMemberships(vaultId: string): MembershipRow[] {
  return selectMembershipsByVault.all(vaultId) as MembershipRow[];
}
export function membershipsForUser(email: string): MembershipRow[] {
  return selectMembershipsByUser.all(email) as MembershipRow[];
}

// ---- users (listing) ----
const selectUsers = db.prepare("SELECT email, name FROM users ORDER BY email");
export function listUsers(): Array<{ email: string; name: string | null }> {
  return selectUsers.all() as Array<{ email: string; name: string | null }>;
}

// ---- capabilities (link metadata, so the share dialog can list + re-render links) ----
export interface Capability {
  id: string;
  resource_type: ResourceType;
  resource: string;
  level: Level;
  label: string | null;
  expires_at: number;
  created_at: number;
}
const insertCapability = db.prepare(
  `INSERT INTO capabilities (id, resource_type, resource, level, label, expires_at, created_at)
   VALUES (@id, @resource_type, @resource, @level, @label, @expires_at, @created_at)`,
);
const selectCapabilitiesByResource = db.prepare(
  "SELECT * FROM capabilities WHERE resource_type = ? AND resource = ? ORDER BY created_at DESC",
);
const deleteCapabilityStmt = db.prepare("DELETE FROM capabilities WHERE id = ?");

export function createCapability(c: Omit<Capability, "created_at">): Capability {
  const row: Capability = { ...c, created_at: now() };
  insertCapability.run(row);
  return row;
}
export function capabilitiesForResource(type: ResourceType, resource: string): Capability[] {
  return selectCapabilitiesByResource.all(type, resource) as Capability[];
}
export function deleteCapability(id: string): void {
  deleteCapabilityStmt.run(id);
}

// ---- collab doc state (Yjs CRDT continuity across unloads) ----
// ONE persisted notion of "what vault content this snapshot is built on",
// honoured identically at load, in the reconciler and in the store:
//
//   state              the latest durable Yjs state of the document
//   source_updated_at  the vault version (updatedAt, ms) the snapshot is based on
//   base_hash          hash of that version's CONTENT — a vault copy with this
//                      hash is not news, whatever its timestamp (metadata-only
//                      write). NULL on rows written before this column existed
//                      (those fall back to the timestamp rule).
//   ahead              0: `state` IS the vault content (rendering it gives the
//                      note). 1: `state` holds changes the vault does not have.
//   base_state         while ahead: the Yjs state that IS the vault content (the
//                      true base of any three-way merge); NULL = unknown.
//   attempts           hashes of the content of vault writes that were SENT but
//                      not confirmed (newest last). A vault copy with one of
//                      these hashes is OUR OWN write whose acknowledgement was
//                      lost — never an external edit. `state` always contains
//                      every attempted write (it is saved BEFORE the write).
//   attempt_state      the Yjs state of the newest attempt, once `state` moved on
//                      (NULL = `state` still is it).
//   attempt_lens       {hash: [characters, UTF-8 bytes]} of the attempted contents:
//                      lets a history lookup rule out versions of another size
//                      without fetching their bodies. Looked up by hash only (a
//                      stale entry is harmless); NULL / missing = unknown.
export interface DocState {
  state: Uint8Array;
  sourceUpdatedAt: number | null;
  baseHash: string | null;
  ahead: boolean;
  /** The Yjs state that equals the vault content: `state` itself when not ahead, the kept base when ahead (null = unknown). */
  base: Uint8Array | null;
  attempts: string[];
  /** The Yjs state of the NEWEST attempted write (what the vault holds if that write landed); null when there is no attempt. */
  attemptState: Uint8Array | null;
  attemptLens?: Record<string, [number, number]>;
}
export interface DocMeta {
  sourceUpdatedAt: number | null;
  baseHash: string | null;
  ahead: boolean;
  attempts: string[];
  /** Size of each attempted content, by hash: [characters, UTF-8 bytes]. Absent for attempts recorded before sizes were. */
  attemptLens?: Record<string, [number, number]>;
}
const parseAttemptLens = (raw: string | null): Record<string, [number, number]> => {
  const out: Record<string, [number, number]> = {};
  if (!raw) return out;
  try {
    const v = JSON.parse(raw) as unknown;
    if (v && typeof v === "object" && !Array.isArray(v)) {
      for (const [hash, pair] of Object.entries(v as Record<string, unknown>)) {
        if (Array.isArray(pair) && typeof pair[0] === "number" && typeof pair[1] === "number") out[hash] = [pair[0], pair[1]];
      }
    }
  } catch {
    /* unknown sizes */
  }
  return out;
};
const DOC_ATTEMPTS_KEPT = 4;
const parseAttempts = (raw: string | null): string[] => {
  if (!raw) return [];
  try {
    const v = JSON.parse(raw) as unknown;
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
  } catch {
    return [];
  }
};
const selectDocState = db.prepare("SELECT state, source_updated_at, base_hash, ahead, base_state, attempts, attempt_state, attempt_lens FROM collab_docs WHERE vault_id = ? AND name = ?");
const selectDocMeta = db.prepare("SELECT source_updated_at, base_hash, ahead, attempts, attempt_lens FROM collab_docs WHERE vault_id = ? AND name = ?");
const upsertDocState = db.prepare(
  `INSERT INTO collab_docs (vault_id, name, state, source_updated_at, base_hash, ahead, base_state, attempts, attempt_state, updated_at)
   VALUES (@vault_id, @name, @state, @source_updated_at, @base_hash, 0, NULL, NULL, NULL, @updated_at)
   ON CONFLICT(vault_id, name) DO UPDATE SET state=@state, source_updated_at=@source_updated_at, base_hash=@base_hash, ahead=0, base_state=NULL, attempts=NULL, attempt_state=NULL, updated_at=@updated_at`,
);

/** CRDT doc state, scoped to a vault (a note id is only unique within a vault).
 *  vaultId defaults to 'primary' so pre-multitenant callers are unaffected. */
export function getDocState(name: string, vaultId = "primary"): DocState | null {
  const row = selectDocState.get(vaultId, name) as { state: Buffer; source_updated_at: number | null; base_hash: string | null; ahead: number; base_state: Buffer | null; attempts: string | null; attempt_state: Buffer | null; attempt_lens: string | null } | undefined;
  if (!row) return null;
  const state = new Uint8Array(row.state);
  const ahead = row.ahead === 1;
  const attempts = parseAttempts(row.attempts);
  return {
    state,
    sourceUpdatedAt: row.source_updated_at,
    baseHash: row.base_hash,
    ahead,
    base: ahead ? (row.base_state ? new Uint8Array(row.base_state) : null) : state,
    attempts,
    attemptState: attempts.length === 0 ? null : row.attempt_state ? new Uint8Array(row.attempt_state) : state,
    attemptLens: parseAttemptLens(row.attempt_lens),
  };
}
/** The same without the Yjs blobs (the reconciler asks every tick). */
export function getDocMeta(name: string, vaultId = "primary"): DocMeta | null {
  const row = selectDocMeta.get(vaultId, name) as { source_updated_at: number | null; base_hash: string | null; ahead: number; attempts: string | null; attempt_lens: string | null } | undefined;
  return row ? { sourceUpdatedAt: row.source_updated_at, baseHash: row.base_hash, ahead: row.ahead === 1, attempts: parseAttempts(row.attempts), attemptLens: parseAttemptLens(row.attempt_lens) } : null;
}
/**
 * The snapshot IS the vault content at `sourceUpdatedAt` (a load, a confirmed
 * write, a write that turned out to be unnecessary). `baseHash` = the hash of
 * that content (omit only where the content is not known: legacy callers).
 */
export function saveDocState(name: string, state: Uint8Array, sourceUpdatedAt: number | null, vaultId = "primary", baseHash: string | null = null): void {
  upsertDocState.run({ vault_id: vaultId, name, state: Buffer.from(state), source_updated_at: sourceUpdatedAt, base_hash: baseHash, updated_at: now() });
}
const insertDocAhead = db.prepare(
  `INSERT INTO collab_docs (vault_id, name, state, source_updated_at, base_hash, ahead, base_state, attempts, attempt_state, updated_at)
   VALUES (@vault_id, @name, @state, NULL, NULL, 1, NULL, @attempts, NULL, @updated_at)`,
);
// RHS column names are the row's OLD values: the base is kept (or taken from the
// last in-sync state), and the newest attempt's state is kept once `state` moves on.
const updateDocAhead = db.prepare(
  `UPDATE collab_docs SET
     base_state = CASE WHEN ahead = 1 THEN base_state ELSE state END,
     attempt_state = CASE WHEN attempts IS NOT NULL AND attempt_state IS NULL THEN state ELSE attempt_state END,
     state = @state, ahead = 1, updated_at = @updated_at
   WHERE vault_id = @vault_id AND name = @name`,
);
const updateDocAttempt = db.prepare(
  `UPDATE collab_docs SET
     base_state = CASE WHEN ahead = 1 THEN base_state ELSE state END,
     state = @state, ahead = 1, attempts = @attempts, attempt_state = NULL, updated_at = @updated_at
   WHERE vault_id = @vault_id AND name = @name`,
);
const deleteDocStateStmt = db.prepare("DELETE FROM collab_docs WHERE vault_id = ? AND name = ?");
/** Drop a note's snapshot altogether (only for a note that has no live document any more — see `discardUnsavedChanges`). */
export function deleteDocState(name: string, vaultId = "primary"): void {
  deleteDocStateStmt.run(vaultId, name);
}
/** The document holds changes the vault does not have: save them, keep the base. */
export function saveDocAhead(name: string, state: Uint8Array, vaultId = "primary"): void {
  const params = { vault_id: vaultId, name, state: Buffer.from(state), updated_at: now() };
  if (updateDocAhead.run(params).changes === 0) insertDocAhead.run({ ...params, attempts: null });
}
/**
 * A vault write of `state` (content hash `hash`) is about to be SENT. Saved first,
 * so that whatever happens to the acknowledgement the snapshot contains what was
 * written and the hash says "this vault copy is ours".
 */
/**
 * `expectSource` (when given) is the row's `source_updated_at` as the store pass
 * saw it when it SNAPSHOTTED `state`. The render between snapshot and this call
 * is awaited; if the reconciler folded an external edit meanwhile the row is now
 * built on a newer version (state, source and base all moved together) and
 * `state` here is OLDER than the row's — saving it would leave a snapshot whose
 * base it does not contain. Then nothing is saved and `false` is returned: the
 * caller re-reads and snapshots again.
 */
const setAttemptLens = db.prepare("UPDATE collab_docs SET attempt_lens = ? WHERE vault_id = ? AND name = ?");
/** `size` = [characters, UTF-8 bytes] of the content being written (see `attempt_lens`). */
export const saveDocAttempt = db.transaction((name: string, state: Uint8Array, hash: string, vaultId: string, expectSource?: number | null, size?: [number, number]): boolean => {
  const meta = getDocMeta(name, vaultId);
  if (expectSource !== undefined && (meta?.sourceUpdatedAt ?? null) !== expectSource) return false;
  const kept = [...(meta?.attempts ?? []).filter((h) => h !== hash), hash].slice(-DOC_ATTEMPTS_KEPT);
  const params = { vault_id: vaultId, name, state: Buffer.from(state), attempts: JSON.stringify(kept), updated_at: now() };
  if (updateDocAttempt.run(params).changes === 0) insertDocAhead.run(params);
  // Sizes of the attempts still recorded (an attempt without one stays "unknown": nothing is ruled out by size).
  const lens: Record<string, [number, number]> = {};
  for (const h of kept) {
    const known = h === hash ? size : meta?.attemptLens?.[h];
    if (known) lens[h] = known;
  }
  setAttemptLens.run(JSON.stringify(lens), vaultId, name);
  return true;
});
const setDocAttempts = db.prepare(
  `UPDATE collab_docs SET attempts = @attempts, attempt_state = CASE WHEN @attempts IS NULL THEN NULL ELSE attempt_state END, attempt_lens = @lens WHERE vault_id = @vault_id AND name = @name`,
);
/**
 * The vault DEFINITELY refused the write of `hash` (a 409, another 4xx): it was
 * not applied, so that content in the vault can never be "ours". The attempt is
 * forgotten — the snapshot stays ahead on its kept base. Left recorded, it made
 * every later external edit an UNCERTAIN merge (which base? did it land?) in
 * ordinary concurrent editing. Only outcome-unknown failures (a timeout, a 5xx,
 * no answer) keep their attempt — and so does a refused one that is not the only
 * attempt recorded (below). The caller must not drop a hash an EARLIER send of
 * the same content may still have landed under (see the store).
 */
export const dropDocAttempt = db.transaction((name: string, vaultId: string, hash: string): void => {
  const meta = getDocMeta(name, vaultId);
  // Only when it is the SOLE attempt. With an older, unanswered attempt still recorded the
  // row's kept state (`attempt_state` / `state`) is THIS attempt's: dropping the hash would
  // leave that state standing for the older attempt — and if the older one then turned out
  // to have landed, a state holding MORE than the vault did would become the certain merge
  // base (later folds deleted the difference, silently). Kept: the fold stays uncertain.
  if (!meta || meta.attempts.length !== 1 || meta.attempts[0] !== hash) return;
  setDocAttempts.run({ vault_id: vaultId, name, attempts: null, lens: null });
});
const confirmDocAttemptStmt = db.prepare(
  `UPDATE collab_docs SET state = COALESCE(attempt_state, state), source_updated_at = @source, base_hash = @hash, ahead = 0, base_state = NULL, attempts = NULL, attempt_state = NULL, updated_at = @updated_at
   WHERE vault_id = @vault_id AND name = @name`,
);
/** Set what the snapshot is built on, without touching `state` (see `rebaseDoc`). */
const rebaseDocStmt = db.prepare(
  `UPDATE collab_docs SET source_updated_at = @source, base_hash = COALESCE(@hash, base_hash),
     base_state = CASE WHEN @base_mode = 'keep' THEN base_state WHEN @base_mode = 'attempt' THEN COALESCE(attempt_state, state) ELSE @base END,
     ahead = CASE WHEN @base_mode = 'keep' THEN ahead ELSE 1 END,
     attempts = CASE WHEN @clear_attempts = 1 THEN NULL ELSE attempts END,
     attempt_state = CASE WHEN @clear_attempts = 1 THEN NULL ELSE attempt_state END,
     updated_at = @updated_at
   WHERE vault_id = @vault_id AND name = @name`,
);
/**
 * The vault moved and the snapshot's BASE moves with it; `state` stays.
 *  - `{ source }`                          metadata-only write: same content, newer version.
 *  - `{ source, hash, base: "attempt" }`   the vault holds OUR attempted write `hash`: the
 *                                          newest attempt's state is the base when it is that
 *                                          attempt, else the base is unknown.
 *  - `{ source, hash, base: <state> }`     an external edit was merged in: `base` is the Yjs
 *                                          state that equals the new vault content (null = unknown).
 */
export function rebaseDoc(name: string, vaultId: string, to: { source: number | null; hash?: string; base?: Uint8Array | null | "attempt" }): void {
  const meta = getDocMeta(name, vaultId);
  if (!meta) return;
  let mode: "keep" | "attempt" | "set" = to.base === undefined ? "keep" : to.base === "attempt" ? "attempt" : "set";
  // Only the NEWEST attempt has a kept state; an older one that landed leaves the base unknown.
  if (mode === "attempt" && meta.attempts[meta.attempts.length - 1] !== to.hash) mode = "set";
  rebaseDocStmt.run({
    vault_id: vaultId,
    name,
    source: to.source,
    hash: to.hash ?? null,
    base_mode: mode,
    base: mode === "set" && to.base instanceof Uint8Array ? Buffer.from(to.base) : null,
    clear_attempts: to.hash !== undefined ? 1 : 0,
    updated_at: now(),
  });
}

// ---- notes whose live state has not reached the vault (collab.ts retries; /acl/workers reports) ----
export interface CollabUnsavedRow {
  vault_id: string;
  name: string;
  doc_name: string;
  since: number;
  /** Why the last write did not happen (a ConversionFailure, `vault <status>`, `conflict`, `unreadable`, `gave_up`). */
  reason: string | null;
  /** 1 = retrying cannot help (the page is too large / the vault refuses it): kept, surfaced, not retried. */
  permanent: number;
  attempts: number;
  last_attempt: number | null;
  next_attempt: number;
}
const markUnsavedStmt = db.prepare(
  `INSERT INTO collab_unsaved (vault_id, name, doc_name, since, reason, permanent) VALUES (@vault_id, @name, @doc_name, @since, @reason, @permanent)
   ON CONFLICT(vault_id, name) DO UPDATE SET reason = @reason, permanent = @permanent, doc_name = @doc_name`,
);
const clearUnsavedStmt = db.prepare("DELETE FROM collab_unsaved WHERE vault_id = ? AND name = ?");
const getUnsavedStmt = db.prepare("SELECT * FROM collab_unsaved WHERE vault_id = ? AND name = ?");
// Least recently attempted first (never-attempted rows lead), so no row can starve the others.
const dueUnsavedStmt = db.prepare("SELECT * FROM collab_unsaved WHERE permanent = 0 AND next_attempt <= ? ORDER BY COALESCE(last_attempt, 0), since LIMIT ?");
const allUnsavedStmt = db.prepare("SELECT * FROM collab_unsaved ORDER BY since LIMIT ?");
const vaultUnsavedStmt = db.prepare("SELECT * FROM collab_unsaved WHERE vault_id = ? ORDER BY since LIMIT ?");
const attemptUnsavedStmt = db.prepare("UPDATE collab_unsaved SET attempts = attempts + 1, last_attempt = @at, next_attempt = @next WHERE vault_id = @vault_id AND name = @name");
const statsUnsavedStmt = db.prepare("SELECT COUNT(*) AS total, COALESCE(SUM(permanent), 0) AS permanent, MIN(since) AS oldest FROM collab_unsaved");
/** Remember that this note's live state (in collab_docs) has not reached the vault yet (`since` is kept across repeats). */
export function markCollabUnsaved(name: string, vaultId: string, docName: string, reason: string | null = null, permanent = false): void {
  markUnsavedStmt.run({ vault_id: vaultId, name, doc_name: docName, since: now(), reason, permanent: permanent ? 1 : 0 });
}
export function clearCollabUnsaved(name: string, vaultId: string): void {
  clearUnsavedStmt.run(vaultId, name);
}
export function getCollabUnsaved(name: string, vaultId: string): CollabUnsavedRow | null {
  return (getUnsavedStmt.get(vaultId, name) as CollabUnsavedRow | undefined) ?? null;
}
export function isCollabUnsaved(name: string, vaultId: string): boolean {
  return getCollabUnsaved(name, vaultId) !== null;
}
/** Rows whose retry is due, least recently attempted first. */
export function dueCollabUnsaved(limit = 5, at = now()): CollabUnsavedRow[] {
  return dueUnsavedStmt.all(at, limit) as CollabUnsavedRow[];
}
/** Oldest first. With `vaultId`, that vault's rows only — filtered BEFORE the limit. */
export function listCollabUnsaved(limit = 50, vaultId?: string): CollabUnsavedRow[] {
  return (vaultId === undefined ? allUnsavedStmt.all(limit) : vaultUnsavedStmt.all(vaultId, limit)) as CollabUnsavedRow[];
}
/** One retry was made: count it and push the next one out (exponential, 1 min → 6 h). */
export function noteCollabUnsavedAttempt(name: string, vaultId: string, at = now()): void {
  const row = getCollabUnsaved(name, vaultId);
  if (!row) return;
  const wait = Math.min(6 * 3600_000, 60_000 * 2 ** Math.min(row.attempts, 9));
  attemptUnsavedStmt.run({ vault_id: vaultId, name, at, next: at + wait });
}
export function collabUnsavedStats(): { total: number; permanent: number; oldestSince: number | null } {
  const r = statsUnsavedStmt.get() as { total: number; permanent: number; oldest: number | null };
  return { total: r.total, permanent: r.permanent, oldestSince: r.oldest };
}

// ---- what a live document held when the vault's copy replaced it (collab.ts) ----
export interface CollabSetAsideRow {
  id: number;
  vault_id: string;
  name: string;
  at: number;
  reason: string;
  kind: string;
  /** Characters of `body`. */
  bytes: number;
}
const SET_ASIDE_BODY_MAX = 2_000_000;
const SET_ASIDE_PER_NOTE = 5;
const SET_ASIDE_DISCARDS_PER_NOTE = 3;
const SET_ASIDE_MAX_AGE_MS = 90 * 24 * 3600_000;
const insertSetAside = db.prepare("INSERT INTO collab_set_aside (vault_id, name, at, reason, kind, body, state) VALUES (?, ?, ?, ?, ?, ?, ?)");
const pruneSetAsideAge = db.prepare("DELETE FROM collab_set_aside WHERE at < ?");
/** Keep the newest N rows of one KIND per note: rows an owner made by discarding (`discarded`) are counted
 *  apart from the rows the system made, so a few discards can never push out an unread `external-replaced` row. */
const pruneSetAsideNote = db.prepare(
  "DELETE FROM collab_set_aside WHERE vault_id = @v AND name = @n AND (reason = 'discarded') = @d AND id NOT IN (SELECT id FROM collab_set_aside WHERE vault_id = @v AND name = @n AND (reason = 'discarded') = @d ORDER BY id DESC LIMIT @keep)",
);
const newestDiscardStmt = db.prepare("SELECT id, body FROM collab_set_aside WHERE vault_id = ? AND name = ? AND reason = 'discarded' ORDER BY id DESC LIMIT 1");
const refreshSetAside = db.prepare("UPDATE collab_set_aside SET at = ?, kind = ?, state = ? WHERE id = ?");
const listSetAsideStmt = db.prepare("SELECT id, vault_id, name, at, reason, kind, length(body) AS bytes FROM collab_set_aside WHERE vault_id = ? ORDER BY id DESC LIMIT ?");
const getSetAsideStmt = db.prepare("SELECT id, vault_id, name, at, reason, kind, body, length(body) AS bytes FROM collab_set_aside WHERE vault_id = ? AND id = ?");
const deleteSetAsideStmt = db.prepare("DELETE FROM collab_set_aside WHERE vault_id = ? AND id = ?");
/** Keep what a document held before the vault's copy replaced it (or before an owner discarded it). Per note the
 *  newest 5 system rows and the newest 3 `discarded` rows, for 90 days. */
export const addCollabSetAside = db.transaction((name: string, vaultId: string, reason: string, kind: string, body: string, state: Uint8Array | null): number => {
  const at = now();
  const text = body.length > SET_ASIDE_BODY_MAX ? body.slice(0, SET_ASIDE_BODY_MAX) : body;
  const blob = state ? Buffer.from(state) : null;
  if (reason === "discarded") {
    // A discard that kept the text and then failed is asked for again: the SAME text is one row, not two.
    const last = newestDiscardStmt.get(vaultId, name) as { id: number; body: string } | undefined;
    if (last && last.body === text) {
      refreshSetAside.run(at, kind, blob, last.id);
      return last.id;
    }
  }
  const id = Number(insertSetAside.run(vaultId, name, at, reason, kind, text, blob).lastInsertRowid);
  pruneSetAsideNote.run({ v: vaultId, n: name, d: 0, keep: SET_ASIDE_PER_NOTE });
  pruneSetAsideNote.run({ v: vaultId, n: name, d: 1, keep: SET_ASIDE_DISCARDS_PER_NOTE });
  pruneSetAsideAge.run(at - SET_ASIDE_MAX_AGE_MS);
  return id;
});
/** Drop set-aside rows past their 90 days (also run by the periodic unsaved sweep: an insert may never come again). */
export function pruneCollabSetAside(at = now()): number {
  return pruneSetAsideAge.run(at - SET_ASIDE_MAX_AGE_MS).changes;
}
const anySetAsideStmt = db.prepare("SELECT 1 FROM collab_set_aside WHERE vault_id = ? LIMIT 1");
/** Does this vault hold any set-aside row at all? (cheap: lets a delete skip resolving an alias when there is nothing to remove) */
export function hasCollabSetAside(vaultId: string): boolean {
  try {
    return anySetAsideStmt.get(vaultId) !== undefined;
  } catch {
    return false;
  }
}
const deleteSetAsideOfNote = db.prepare("DELETE FROM collab_set_aside WHERE vault_id = ? AND name = ?");
/** Other per-note rows that go with a purged note (tables owned by other modules, e.g. notification_page_levels). */
const notePurgedListeners: Array<(vaultId: string, noteId: string) => void> = [];
export function onNotePurged(fn: (vaultId: string, noteId: string) => void): void {
  notePurgedListeners.push(fn);
}
/** The note is gone for good (purged from the Trash, deleted): what its page once held goes with it. Never throws. */
export function deleteCollabSetAsideForNote(vaultId: string, noteId: string): number {
  for (const fn of notePurgedListeners) {
    try { fn(vaultId, noteId); } catch { /* another module's cleanup never blocks the purge */ }
  }
  try {
    return deleteSetAsideOfNote.run(vaultId, noteId).changes;
  } catch {
    return 0;
  }
}
export function listCollabSetAside(vaultId: string, limit = 200): CollabSetAsideRow[] {
  return listSetAsideStmt.all(vaultId, limit) as CollabSetAsideRow[];
}
export function getCollabSetAside(id: number, vaultId: string): (CollabSetAsideRow & { body: string }) | null {
  return (getSetAsideStmt.get(vaultId, id) as (CollabSetAsideRow & { body: string }) | undefined) ?? null;
}
export function deleteCollabSetAside(id: number, vaultId: string): boolean {
  return deleteSetAsideStmt.run(vaultId, id).changes > 0;
}

// ---- human collaboration command receipts (see the table comment above) ----
export interface CollabCommandReceipt {
  vault_id: string;
  note_id: string;
  doc_name: string;
  actor: string;
  request_id: string;
  command_hash: string;
  kind: string;
  result: string;
  state: "applied" | "durable";
  created_at: number;
  durable_at: number | null;
  body_bytes: number;
  comment_bytes: number;
}
/** An unconfirmed receipt, as the load/store paths handle it. */
export interface UnconfirmedCollabReceipt {
  rowid: number;
  kind: string;
  result: string;
}
const selectCollabReceipt = db.prepare(
  "SELECT * FROM collab_command_receipts WHERE vault_id = ? AND note_id = ? AND actor = ? AND request_id = ?",
);
const insertCollabReceiptStmt = db.prepare(
  `INSERT INTO collab_command_receipts (vault_id, note_id, doc_name, actor, request_id, command_hash, kind, result, state, created_at, durable_at, body_bytes, comment_bytes)
   VALUES (@vault_id, @note_id, @doc_name, @actor, @request_id, @command_hash, @kind, @result, 'applied', @created_at, NULL, @body_bytes, @comment_bytes)`,
);
const selectUnconfirmedCollabReceipts = db.prepare(
  "SELECT rowid, kind, result FROM collab_command_receipts WHERE doc_name = ? AND state = 'applied' ORDER BY rowid",
);
const confirmCollabReceiptStmt = db.prepare("UPDATE collab_command_receipts SET state = 'durable', durable_at = ? WHERE rowid = ? AND state = 'applied'");
const dropUnconfirmedCollabReceiptsStmt = db.prepare("DELETE FROM collab_command_receipts WHERE doc_name = ? AND state = 'applied'");
const countCollabReceiptsStmt = db.prepare("SELECT COUNT(*) AS n FROM collab_command_receipts WHERE vault_id = ? AND note_id = ?");
const countCollabReceiptsActorStmt = db.prepare("SELECT COUNT(*) AS n FROM collab_command_receipts WHERE vault_id = ? AND note_id = ? AND actor = ?");
const pruneCollabReceiptsStmt = db.prepare("DELETE FROM collab_command_receipts WHERE created_at < ?");
const pruneCollabReceiptsDocStmt = db.prepare("DELETE FROM collab_command_receipts WHERE vault_id = ? AND note_id = ? AND created_at < ?");

export function getCollabReceipt(vaultId: string, noteId: string, actor: string, requestId: string): CollabCommandReceipt | null {
  return (selectCollabReceipt.get(vaultId, noteId, actor, requestId) as CollabCommandReceipt | undefined) ?? null;
}
/** Record a command as applied-in-memory. Throws on a duplicate key. */
export function insertCollabReceipt(r: Omit<CollabCommandReceipt, "state" | "durable_at" | "body_bytes" | "comment_bytes"> & { body_bytes?: number; comment_bytes?: number }): void {
  insertCollabReceiptStmt.run({ body_bytes: 0, comment_bytes: 0, ...r });
}
const deleteCollabReceiptStmt = db.prepare("DELETE FROM collab_command_receipts WHERE rowid = ? AND state = 'applied'");
/** Forget unconfirmed receipts whose change is no longer in the document. */
export function deleteUnconfirmedCollabReceipts(rowids: number[]): void {
  for (const r of rowids) deleteCollabReceiptStmt.run(r);
}
const actorUsageStmt = db.prepare(
  `SELECT
     SUM(CASE WHEN kind IN ('resolve','delete-comment') THEN 0 ELSE 1 END) AS growing,
     SUM(CASE WHEN kind IN ('resolve','delete-comment') THEN 1 ELSE 0 END) AS housekeeping,
     COALESCE(SUM(body_bytes), 0) AS body,
     COALESCE(SUM(comment_bytes), 0) AS comments
   FROM collab_command_receipts WHERE vault_id = ? AND note_id = ? AND actor = ?`,
);
/** One actor's recent use of one document (within retention). */
export function collabActorUsage(vaultId: string, noteId: string, actor: string): { growing: number; housekeeping: number; body: number; comments: number } {
  const r = actorUsageStmt.get(vaultId, noteId, actor) as { growing: number | null; housekeeping: number | null; body: number; comments: number };
  return { growing: r.growing ?? 0, housekeeping: r.housekeeping ?? 0, body: r.body, comments: r.comments };
}
/** The commands applied to this in-memory document that no store has confirmed yet. */
export function unconfirmedCollabReceipts(docName: string): UnconfirmedCollabReceipt[] {
  return selectUnconfirmedCollabReceipts.all(docName) as UnconfirmedCollabReceipt[];
}
/**
 * The in-memory document is being (re)loaded: its unconfirmed changes are gone.
 * Returns the rows it forgot (so the loader can clean up what they left in a
 * half-saved snapshot), read and deleted in one transaction.
 */
export const takeUnconfirmedCollabReceipts = db.transaction((docName: string): UnconfirmedCollabReceipt[] => {
  const rows = unconfirmedCollabReceipts(docName);
  if (rows.length) dropUnconfirmedCollabReceiptsStmt.run(docName);
  return rows;
});
export function countCollabReceipts(vaultId: string, noteId: string, actor?: string): number {
  const row = actor === undefined ? countCollabReceiptsStmt.get(vaultId, noteId) : countCollabReceiptsActorStmt.get(vaultId, noteId, actor);
  return (row as { n: number }).n;
}
/** Retention: drop receipts created before `cutoff` (one document, or all). */
export function pruneCollabReceipts(cutoff: number, vaultId?: string, noteId?: string): number {
  return vaultId !== undefined && noteId !== undefined
    ? pruneCollabReceiptsDocStmt.run(vaultId, noteId, cutoff).changes
    : pruneCollabReceiptsStmt.run(cutoff).changes;
}
/**
 * Persist a document's Yjs state and confirm EXACTLY the receipts in `confirm`,
 * in ONE transaction. `confirm` is the set the caller captured in the same
 * synchronous section in which it rendered the content it then wrote to the
 * vault — so a receipt turns 'durable' only if the vault copy really contains
 * its change. A command applied while that vault write was in flight is in the
 * snapshot but NOT in `confirm`; its own store confirms it. Pass [] when the
 * vault write failed.
 */
export const saveDocStateConfirming = db.transaction(
  (name: string, state: Uint8Array, sourceUpdatedAt: number | null, vaultId: string, confirm: number[], baseHash: string | null = null): number => {
    saveDocState(name, state, sourceUpdatedAt, vaultId, baseHash);
    let n = 0;
    const at = now();
    for (const rowid of confirm) n += confirmCollabReceiptStmt.run(at, rowid).changes;
    return n;
  },
);
/** The attempted vault write was acknowledged: the snapshot saved with the attempt IS the vault content now. Confirms the commands it carried, in the same transaction. */
export const confirmDocAttempt = db.transaction((name: string, vaultId: string, sourceUpdatedAt: number | null, hash: string, confirm: number[]): number => {
  // Only while the row still records this attempt. If it was rebased while the
  // write was in flight (the reconciler merged an external edit made on top of
  // it), the row is already built on something NEWER than this write: claiming
  // "in step with <this write>" would misdescribe it. The commands the write
  // carried did reach the vault and are confirmed either way.
  if (getDocMeta(name, vaultId)?.attempts.includes(hash)) confirmDocAttemptStmt.run({ vault_id: vaultId, name, source: sourceUpdatedAt, hash, updated_at: now() });
  let n = 0;
  const at = now();
  for (const rowid of confirm) n += confirmCollabReceiptStmt.run(at, rowid).changes;
  return n;
});

// ---- grants (peer subject) ----
// Expired peer grants (TTL, 4.3) simply don't load → federation access lapses on
// its own with no sweep needed. NULL expires_at = never expires.
const selectGrantsByPeer = db.prepare(
  "SELECT * FROM grants WHERE subject_type = 'peer' AND subject = ? AND (expires_at IS NULL OR expires_at > ?)",
);
/** Grants attached to a paired peer (matched by its pubkey), excluding expired. */
export function grantsForPeer(pubkey: string): Grant[] {
  return hydrateAll(selectGrantsByPeer.all(pubkey, now()));
}

// ---- publications (Horizon B) ----
export interface Publication {
  id: string;
  /** The vault this publication serves from. Rows from before multi-vault
   *  publishing carry the migration default 'primary', so they behave
   *  byte-identically; readers still treat null/undefined as 'primary'
   *  defensively (a hand-inserted row). */
  vault_id: string;
  resource_type: ResourceType;
  resource: string;
  template: string;
  title: string | null;
  home_note_id: string | null;
  excluded_note_ids: string | null; // JSON string[]
  password_hash: string | null;
  theme: string | null;
  expires_at: number | null;
  created_by: string | null;
  created_at: number;
}
/** The vault a publication belongs to ('primary' for pre-multi-vault rows). */
export const publicationVaultId = (pub: Publication): string => pub.vault_id ?? "primary";
const insertPublication = db.prepare(
  `INSERT INTO publications (id, vault_id, resource_type, resource, template, title, home_note_id, excluded_note_ids, password_hash, theme, expires_at, created_by, created_at)
   VALUES (@id, @vault_id, @resource_type, @resource, @template, @title, @home_note_id, @excluded_note_ids, @password_hash, @theme, @expires_at, @created_by, @created_at)`,
);
const selectPublication = db.prepare("SELECT * FROM publications WHERE id = ?");
const selectPublicationByResource = db.prepare(
  "SELECT * FROM publications WHERE vault_id = ? AND resource_type = ? AND resource = ? LIMIT 1",
);
const selectPublications = db.prepare("SELECT * FROM publications ORDER BY created_at DESC");
const deletePublicationStmt = db.prepare("DELETE FROM publications WHERE id = ?");
const updatePublicationStmt = db.prepare(
  `UPDATE publications SET template=@template, title=@title, home_note_id=@home_note_id, excluded_note_ids=@excluded_note_ids, password_hash=@password_hash, theme=@theme, expires_at=@expires_at WHERE id=@id`,
);

export function createPublication(
  p: Omit<Publication, "created_at" | "excluded_note_ids" | "vault_id"> & {
    excluded_note_ids?: string | null;
    /** Defaults to 'primary' — every pre-multi-vault call site is unchanged. */
    vault_id?: string;
  },
): Publication {
  const row: Publication = { excluded_note_ids: null, vault_id: "primary", ...p, created_at: now() };
  insertPublication.run(row);
  return row;
}

/** Parsed list of note ids excluded from a publication's public set (defaults to
 *  [] when unset or malformed). */
export function excludedNoteIds(pub: Publication): string[] {
  if (!pub.excluded_note_ids) return [];
  try {
    const parsed = JSON.parse(pub.excluded_note_ids);
    return Array.isArray(parsed) ? parsed.filter((s): s is string => typeof s === "string") : [];
  } catch {
    return [];
  }
}
export function getPublicationBySlug(slug: string): Publication | null {
  return (selectPublication.get(slug) as Publication | undefined) ?? null;
}
export function getPublicationByResource(type: ResourceType, resource: string, vaultId = "primary"): Publication | null {
  return (selectPublicationByResource.get(vaultId, type, resource) as Publication | undefined) ?? null;
}
export function listPublications(): Publication[] {
  return selectPublications.all() as Publication[];
}
export function deletePublication(slug: string): void {
  db.transaction(() => {
    db.prepare("DELETE FROM publication_presentations WHERE slug = ?").run(slug);
    db.prepare("DELETE FROM publication_presentation_history WHERE slug = ?").run(slug);
    deletePublicationStmt.run(slug);
  })();
}
/** Patch the mutable fields of a publication (title/home/excluded/password/theme/expiry). */
export function updatePublication(
  slug: string,
  patch: Partial<Pick<Publication, "template" | "title" | "home_note_id" | "excluded_note_ids" | "password_hash" | "theme" | "expires_at">>,
): Publication | null {
  const existing = getPublicationBySlug(slug);
  if (!existing) return null;
  const merged: Publication = { ...existing, ...patch };
  updatePublicationStmt.run({
    id: slug,
    template: merged.template,
    title: merged.title,
    home_note_id: merged.home_note_id,
    excluded_note_ids: merged.excluded_note_ids,
    password_hash: merged.password_hash,
    theme: merged.theme,
    expires_at: merged.expires_at,
  });
  return merged;
}

// ---- peers (Horizon C) ----
export interface Peer {
  pubkey: string;
  email: string | null;
  label: string | null;
  created_at: number;
  paired_at: number | null;
  collab_url: string | null;
}
const insertPeer = db.prepare(
  `INSERT INTO peers (pubkey, email, label, created_at, paired_at, collab_url)
   VALUES (@pubkey, @email, @label, @created_at, @paired_at, @collab_url)
   ON CONFLICT(pubkey) DO UPDATE SET email=@email, label=@label, paired_at=@paired_at,
     collab_url=COALESCE(@collab_url, collab_url)`,
);
const selectPeer = db.prepare("SELECT * FROM peers WHERE pubkey = ?");
const selectPeers = db.prepare("SELECT * FROM peers ORDER BY created_at DESC");
const deletePeerStmt = db.prepare("DELETE FROM peers WHERE pubkey = ?");
const updatePeerCollabUrl = db.prepare("UPDATE peers SET collab_url = ? WHERE pubkey = ?");

export function upsertPeer(p: { pubkey: string; email?: string | null; label?: string | null; paired_at?: number | null; collab_url?: string | null }): Peer {
  const row: Peer = {
    pubkey: p.pubkey,
    email: p.email ?? null,
    label: p.label ?? null,
    created_at: now(),
    paired_at: p.paired_at ?? null,
    // COALESCE in the upsert preserves an existing URL when this call omits one.
    collab_url: p.collab_url ?? null,
  };
  insertPeer.run(row);
  return (selectPeer.get(p.pubkey) as Peer);
}
export function setPeerCollabUrl(pubkey: string, url: string | null): void {
  updatePeerCollabUrl.run(url, pubkey);
}
export function getPeer(pubkey: string): Peer | null {
  return (selectPeer.get(pubkey) as Peer | undefined) ?? null;
}
export function listPeers(): Peer[] {
  return selectPeers.all() as Peer[];
}
export function removePeer(pubkey: string): void {
  if (deletePeerStmt.run(pubkey).changes) notifyAccessChanged();
}

// ---- peer pairing codes (single-use, hashed, TTL'd) ----
const insertPairing = db.prepare(
  `INSERT INTO peer_pairings (code_hash, label, created_by, created_at, expires_at)
   VALUES (?, ?, ?, ?, ?)`,
);
const selectPairing = db.prepare("SELECT * FROM peer_pairings WHERE code_hash = ?");
const markPairingUsed = db.prepare("UPDATE peer_pairings SET used_at = ? WHERE code_hash = ?");

export interface Pairing {
  code_hash: string;
  label: string | null;
  created_by: string | null;
  created_at: number;
  expires_at: number;
  used_at: number | null;
}
export function storePairing(codeHash: string, label: string | null, createdBy: string, ttlMs: number): void {
  insertPairing.run(codeHash, label, createdBy, now(), now() + ttlMs);
}
/** Consume a pairing code (single-use). Returns the row if still valid, else null. */
export function consumePairing(codeHash: string): Pairing | null {
  const row = selectPairing.get(codeHash) as Pairing | undefined;
  if (!row || row.used_at || row.expires_at < now()) return null;
  markPairingUsed.run(now(), codeHash);
  return row;
}

// ---- spaces ----
export interface Space {
  id: string;
  title: string | null;
  scope_include_tags: string | null; // JSON string[]
  scope_exclude_tags: string | null; // JSON string[]
  path_prefix: string | null;
  created_by: string | null;
  created_at: number;
}
const insertSpace = db.prepare(
  `INSERT INTO spaces (id, title, scope_include_tags, scope_exclude_tags, path_prefix, created_by, created_at)
   VALUES (@id, @title, @scope_include_tags, @scope_exclude_tags, @path_prefix, @created_by, @created_at)`,
);
const selectSpace = db.prepare("SELECT * FROM spaces WHERE id = ?");
const selectSpaces = db.prepare("SELECT * FROM spaces ORDER BY created_at DESC");
const deleteSpaceStmt = db.prepare("DELETE FROM spaces WHERE id = ?");

export function createSpace(s: Omit<Space, "created_at">): Space {
  const row: Space = { ...s, created_at: now() };
  insertSpace.run(row);
  return row;
}
export function getSpace(id: string): Space | null {
  return (selectSpace.get(id) as Space | undefined) ?? null;
}
export function listSpaces(): Space[] {
  return selectSpaces.all() as Space[];
}
export function deleteSpace(id: string): void {
  deleteSpaceStmt.run(id);
}

// ---- federated notes (cross-vault identity map) ----
export interface FederatedNote {
  space_note_key: string;
  space_id: string;
  local_id: string;
  kind: string;
  peer_synced_at: number | null;
  source_updated_at: number | null;
  created_at: number;
  vault_id: string; // the tenant this hub maps the federated note into (default 'primary')
}
const insertFederatedNote = db.prepare(
  `INSERT INTO federated_notes (space_note_key, space_id, local_id, kind, peer_synced_at, source_updated_at, created_at)
   VALUES (@space_note_key, @space_id, @local_id, @kind, @peer_synced_at, @source_updated_at, @created_at)
   ON CONFLICT(space_note_key) DO UPDATE SET local_id=@local_id, kind=@kind, peer_synced_at=@peer_synced_at, source_updated_at=@source_updated_at`,
);
const selectFederatedByKey = db.prepare("SELECT * FROM federated_notes WHERE space_note_key = ?");
const selectFederatedByLocal = db.prepare("SELECT * FROM federated_notes WHERE local_id = ?");
const selectFederatedBySpace = db.prepare("SELECT * FROM federated_notes WHERE space_id = ?");
const deleteFederatedStmt = db.prepare("DELETE FROM federated_notes WHERE space_note_key = ?");

export function upsertFederatedNote(
  f: Omit<FederatedNote, "created_at" | "vault_id"> & { created_at?: number; vault_id?: string },
): FederatedNote {
  // vault_id is not written by the prepared statement (the DB column defaults to
  // 'primary'); it's carried on the read shape only. Callers may omit it — and it
  // must NOT be passed to .run() (better-sqlite3 rejects unknown named params).
  const created_at = f.created_at ?? now();
  insertFederatedNote.run({
    space_note_key: f.space_note_key,
    space_id: f.space_id,
    local_id: f.local_id,
    kind: f.kind,
    peer_synced_at: f.peer_synced_at,
    source_updated_at: f.source_updated_at,
    created_at,
  });
  return { ...f, vault_id: f.vault_id ?? "primary", created_at };
}
export function getFederatedByKey(key: string): FederatedNote | null {
  return (selectFederatedByKey.get(key) as FederatedNote | undefined) ?? null;
}
export function getFederatedByLocal(localId: string): FederatedNote | null {
  return (selectFederatedByLocal.get(localId) as FederatedNote | undefined) ?? null;
}
export function federatedNotesForSpace(spaceId: string): FederatedNote[] {
  return selectFederatedBySpace.all(spaceId) as FederatedNote[];
}
/** The space ids a local note participates in (for permissions.NoteRef.spaceIds). */
export function spaceIdsForLocalNote(localId: string): string[] {
  return [...new Set((selectFederatedByLocal.all(localId) as FederatedNote[]).map((f) => f.space_id))];
}
export function deleteFederatedNote(key: string): void {
  deleteFederatedStmt.run(key);
}

// ---- federation outbox (queued Yjs updates for offline peers) ----
const insertOutbox = db.prepare(
  `INSERT INTO federation_outbox (space_note_key, peer_pubkey, update_blob, queued_at)
   VALUES (?, ?, ?, ?)`,
);
const selectOutboxByPeer = db.prepare(
  "SELECT * FROM federation_outbox WHERE peer_pubkey = ? ORDER BY id ASC",
);
const deleteOutboxStmt = db.prepare("DELETE FROM federation_outbox WHERE id = ?");

export interface OutboxItem {
  id: number;
  space_note_key: string;
  peer_pubkey: string;
  update_blob: Uint8Array;
  queued_at: number;
}
export function queueOutbox(spaceNoteKey: string, peerPubkey: string, update: Uint8Array): void {
  insertOutbox.run(spaceNoteKey, peerPubkey, Buffer.from(update), now());
}
export function outboxForPeer(pubkey: string): OutboxItem[] {
  const rows = selectOutboxByPeer.all(pubkey) as Array<{
    id: number; space_note_key: string; peer_pubkey: string; update_blob: Buffer; queued_at: number;
  }>;
  return rows.map((r) => ({ ...r, update_blob: new Uint8Array(r.update_blob) }));
}
export function clearOutboxItem(id: number): void {
  deleteOutboxStmt.run(id);
}

// ── peer-edit audit (4.3) ─────────────────────────────────────────────────────
export interface PeerEdit {
  id: number;
  space_note_key: string;
  local_id: string;
  peer_pubkey: string;
  edited_at: number;
}
const insertPeerEdit = db.prepare(
  "INSERT INTO peer_edits (space_note_key, local_id, peer_pubkey, edited_at) VALUES (?, ?, ?, ?)",
);
const selectPeerEdits = db.prepare("SELECT * FROM peer_edits ORDER BY edited_at DESC, id DESC LIMIT ?");
export function recordPeerEdit(spaceNoteKey: string, localId: string, peerPubkey: string): void {
  insertPeerEdit.run(spaceNoteKey, localId, peerPubkey, now());
}
export function listPeerEdits(limit = 200): PeerEdit[] {
  return selectPeerEdits.all(limit) as PeerEdit[];
}

// ---- pending suggestions (durable; survive restart) ----
export interface Suggestion {
  id: string;
  space_note_key: string | null;
  note_id: string;
  author: string | null;
  author_kind: string | null;
  summary: string | null;
  payload: string;
  status: "pending" | "accepted" | "rejected";
  created_at: number;
  resolved_at: number | null;
}
const insertSuggestion = db.prepare(
  `INSERT INTO pending_suggestions (id, space_note_key, note_id, author, author_kind, summary, payload, status, created_at, resolved_at)
   VALUES (@id, @space_note_key, @note_id, @author, @author_kind, @summary, @payload, @status, @created_at, @resolved_at)`,
);
const selectSuggestion = db.prepare("SELECT * FROM pending_suggestions WHERE id = ?");
const selectSuggestionsByStatus = db.prepare(
  "SELECT * FROM pending_suggestions WHERE status = ? ORDER BY created_at DESC",
);
const selectAllSuggestions = db.prepare("SELECT * FROM pending_suggestions ORDER BY created_at DESC");
const selectSuggestionsByNote = db.prepare(
  "SELECT * FROM pending_suggestions WHERE note_id = ? ORDER BY created_at DESC",
);
const updateSuggestionStatus = db.prepare(
  "UPDATE pending_suggestions SET status = ?, resolved_at = ? WHERE id = ?",
);
const deleteSuggestionStmt = db.prepare("DELETE FROM pending_suggestions WHERE id = ?");

export function createSuggestion(
  s: Omit<Suggestion, "created_at" | "resolved_at" | "status"> & { status?: Suggestion["status"] },
): Suggestion {
  const row: Suggestion = { ...s, status: s.status ?? "pending", created_at: now(), resolved_at: null };
  insertSuggestion.run(row);
  return row;
}
export function getSuggestion(id: string): Suggestion | null {
  return (selectSuggestion.get(id) as Suggestion | undefined) ?? null;
}
export function listSuggestions(status?: Suggestion["status"]): Suggestion[] {
  return (status ? selectSuggestionsByStatus.all(status) : selectAllSuggestions.all()) as Suggestion[];
}
export function suggestionsForNote(noteId: string): Suggestion[] {
  return selectSuggestionsByNote.all(noteId) as Suggestion[];
}
export function setSuggestionStatus(id: string, status: Suggestion["status"]): void {
  updateSuggestionStatus.run(status, now(), id);
}
export function deleteSuggestion(id: string): void {
  deleteSuggestionStmt.run(id);
}

// ---- federation mirror requests (inbound space-share, owner-reviewed) ----
export interface MirrorRequest {
  id: string;
  peer_pubkey: string;
  space_id: string;
  space_title: string | null;
  payload: string; // JSON [{ spaceNoteKey, kind, title? }]
  status: "pending" | "accepted" | "rejected";
  created_at: number;
  resolved_at: number | null;
}
const insertMirrorReq = db.prepare(
  `INSERT INTO federation_mirror_requests (id, peer_pubkey, space_id, space_title, payload, status, created_at, resolved_at)
   VALUES (@id, @peer_pubkey, @space_id, @space_title, @payload, 'pending', @created_at, NULL)`,
);
const selectMirrorReq = db.prepare("SELECT * FROM federation_mirror_requests WHERE id = ?");
const selectPendingMirrorByPeerSpace = db.prepare(
  "SELECT * FROM federation_mirror_requests WHERE peer_pubkey = ? AND space_id = ? AND status = 'pending' LIMIT 1",
);
const selectMirrorByStatus = db.prepare("SELECT * FROM federation_mirror_requests WHERE status = ? ORDER BY created_at DESC");
const selectAllMirror = db.prepare("SELECT * FROM federation_mirror_requests ORDER BY created_at DESC");
const updateMirrorPayload = db.prepare("UPDATE federation_mirror_requests SET payload = ?, space_title = ? WHERE id = ?");
const updateMirrorStatus = db.prepare("UPDATE federation_mirror_requests SET status = ?, resolved_at = ? WHERE id = ?");
const deleteMirrorReqStmt = db.prepare("DELETE FROM federation_mirror_requests WHERE id = ?");

/** Create (or, if one is already pending for this peer+space, refresh) a mirror
 *  request. Idempotent so a peer re-pushing the same space updates the manifest
 *  instead of piling up duplicates. */
export function upsertMirrorRequest(r: {
  peer_pubkey: string;
  space_id: string;
  space_title?: string | null;
  payload: string;
}): MirrorRequest {
  const existing = selectPendingMirrorByPeerSpace.get(r.peer_pubkey, r.space_id) as MirrorRequest | undefined;
  if (existing) {
    updateMirrorPayload.run(r.payload, r.space_title ?? existing.space_title, existing.id);
    return { ...existing, payload: r.payload, space_title: r.space_title ?? existing.space_title };
  }
  const row: MirrorRequest = {
    id: randomUUID(),
    peer_pubkey: r.peer_pubkey,
    space_id: r.space_id,
    space_title: r.space_title ?? null,
    payload: r.payload,
    status: "pending",
    created_at: now(),
    resolved_at: null,
  };
  insertMirrorReq.run(row);
  return row;
}
export function getMirrorRequest(id: string): MirrorRequest | null {
  return (selectMirrorReq.get(id) as MirrorRequest | undefined) ?? null;
}
export function listMirrorRequests(status?: MirrorRequest["status"]): MirrorRequest[] {
  return (status ? selectMirrorByStatus.all(status) : selectAllMirror.all()) as MirrorRequest[];
}
export function setMirrorRequestStatus(id: string, status: MirrorRequest["status"]): void {
  updateMirrorStatus.run(status, now(), id);
}
export function deleteMirrorRequest(id: string): void {
  deleteMirrorReqStmt.run(id);
}

// Bootstrap the implicit default workspace. Done HERE (module end) so the `now`
// helper it uses is already initialized (a call up where the functions are
// defined would hit the temporal dead zone).
ensureDefaultWorkspace();

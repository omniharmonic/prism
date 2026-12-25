# App Review demo server (guideline 2.1)

A small Prism Server with made-up sample content and one reviewer account, so App Review can
sign in to the iPhone/iPad app (launch plan decision 7: a **separate macOS user on the Mini**,
running the host bundle, sample data only). Everything here is run by the **owner, on the demo
host, as the demo user**. Nothing in this folder is run against production, and nothing here
touches the production user's files, ports, launchd agents or tunnel.

| File | What it is |
|---|---|
| `demo.env.example` | the settings (ports, prefix, host name, accounts) — copy to `~/demo.env` |
| `install.sh [--dry-run]` | sets up the demo's own Parachute + `prism install` + token + start; idempotent |
| `reset.sh [--dry-run]` | wipe every note, reset the server's database, reseed, print a new reviewer password |
| `seed.mjs` / `seed-lib.mjs` / `content.mjs` | the seed (sample pages + reviewer) over the demo server's HTTP API |
| `parachute.plist.in` | the demo Parachute's launchd agent (rendered by `install.sh`) |
| `cloudflared.yml.template` | the demo's Cloudflare tunnel (template only) |
| `reviewer-notes.template.md` | the App Review notes text (no secrets): Prism Workspace, and a Comms section |

## Design

**Isolation from production.**
- **Another macOS user** (`prism-demo`, a *Standard* account — the scripts refuse an admin and
  refuse to run as anyone else). macOS keeps the production user's home (`0700`), Keychain and
  `gui/<uid>` launchd domain out of its reach; it never has the production vault token, hub admin,
  APNs key or tunnel credentials.
- **Its own ports**, all on `127.0.0.1`: Prism Server **18787**, Parachute hub **18939**, vault
  **18940**. Production's **1939 / 1940 / 8787** are refused by every script and by the seed
  (also when the demo's own `config/.env` names one).
- **Its own data**: install prefix `~/PrismDemo/Host`, Parachute home `~/PrismDemo/parachute`
  (never `~/.parachute`, never the default production prefix), its own vault `demo`.
- **Its own public name** (`demo.<your domain>`) through **its own tunnel**, run by the demo user.
- **Sample data only** (`content.mjs`, fictional; `apps/server/test/demo-server.test.ts` checks it
  and the whole folder against the public-snapshot personal-data patterns). No ingest, no real agent,
  no push, no mail is configured on the demo server (the Omni demo below is a scripted stand-in).

**Which Parachute, and why not `prism setup`.** Prism's stock fallback runs Parachute only on the
default ports (hub 1939, vault 1940 — `docs/host-bundle.md`, "Stock Parachute"), which production
uses; and `prism setup`'s vault step would find production's Parachute answering on `:1940` and
*reuse* it. So the kit **never runs `prism setup`**. It runs the same stock Parachute
(`@openparachute/hub@0.7.19`, `@openparachute/vault@0.7.9`, installed for the demo user) under its
own launchd agent with `PARACHUTE_HOME=~/PrismDemo/parachute`, `PORT=18939`, the vault's port in
`vault/config.yaml`, and loopback binding — then `prism install --parachute external` points the demo
server at it. **The issuer bug** (stock `auth mint-token` takes the issuer from
`<PARACHUTE_HOME>/hub/run/hub.port`, which `parachute serve` never writes, so a hub on a non-default
port mints tokens its own vault rejects) is handled the way the Parachute compatibility suite does:
`install.sh` writes `hub/run/hub.port` = `18939` **before** any token is minted, and rotates the
operator token once if it names another issuer.

**The canonical-port rule (found on the Mini, 2026-11-05).** Stock hub 0.7.x's supervisor snaps
every first-party module back to its compiled-in port before spawning it
(`commands/serve-boot.ts` `reconcilePortToCanonical`) — for the vault that is **1940, production's
port**, whatever `vault/config.yaml` says. Its only exception is another row of the *same*
`services.json` already holding that port; it never looks at what listens on the machine. The
first run therefore started the demo vault on 1940 (production happened to be down, see below).
`install.sh` now writes a placeholder row `prism-demo-port-reservation` on 1940 into the demo's
`services.json` before the hub starts (no `installDir` and an unknown name → the supervisor skips
it, `no-spec`; **no `paths`** → the hub never proxies anything to it), keeps the vault row on
18940, and after the start refuses — and stops the agent — if the demo user listens on any
production port. A Parachute upgrade or `parachute doctor --fix` could remove the row: re-run
`install.sh` after either (it checks the row every run).

**Keep BOTH macOS users logged in.** Every launchd agent here and in production lives in its
user's `gui/<uid>` domain, which exists only while that user is logged in. Switch between them
with Fast User Switching (lock screen / menu-bar user menu → **Switch User**), never **Log Out**:
logging the production user out stops production (pm2, the Parachute hub, the tunnels) — that
is what happened on 2026-11-05 while this kit was installed.

**How the seed signs in.** Like `prism signin`: the host key the demo server keeps in its own data
folder (readable only by the demo user) buys a one-time owner link on loopback, spent on loopback.
This works with `TRUST_LOCAL` off (only the Omni demo turns it on, below); no token is copied anywhere.

**The reviewer account** is a workspace **member** with edit access to the demo vault — not the
owner and not an admin — so App Review can try **Settings → Account → Delete account**
(guideline 5.1.1(v); the server owner cannot delete itself). `reset.sh` brings it back.

## Owner run steps (on the Mini)

1. **Create the user** (System Settings → Users & Groups → Add User): *Standard*, name
   `prism-demo`. Log in to it once in the GUI (Fast User Switching), so it has a login session —
   launchd user agents run only while the user is logged in. Keep it logged in (or enable
   automatic login for it only if the Mini's own policy allows that).
2. **As `prism-demo`** (its own Terminal in its GUI session — not `sudo -u`, launchd needs the
   user's own `gui/<uid>` domain):
   ```bash
   curl -fsSL https://bun.sh/install | bash
   ~/.bun/bin/bun add -g @openparachute/hub@0.7.19 @openparachute/vault@0.7.9
   mkdir -p ~/prism-host && tar -xzf prism-host-<version>-darwin-arm64.tar.gz -C ~/prism-host --strip-components=1
   cp -R <copy of this folder> ~/demo-kit          # scripts/demo-server from the release commit
   cp ~/demo-kit/demo.env.example ~/demo.env && chmod 600 ~/demo.env   # set DEMO_HOST
   bash ~/demo-kit/install.sh --dry-run            # read the plan
   bash ~/demo-kit/install.sh                      # stops once for the admin password:
   PARACHUTE_HOME=~/PrismDemo/parachute PARACHUTE_HUB_PORT=18939 ~/.bun/bin/parachute auth set-password
   bash ~/demo-kit/install.sh                      # again: hub agent, prism install, token, start
   ```
   The admin password is the demo Parachute's own (keep it in the owner's password manager); it
   is never production's.
3. **Tunnel**: `brew install cloudflared` if missing, then follow `cloudflared.yml.template`
   (a tunnel of its own, DNS `demo.<your domain>` → `http://127.0.0.1:18787`). Check from outside:
   `curl -s https://demo.<your domain>/health?live=1` → `{"ok":true,"live":true}`.
4. **Seed + reviewer**: `bash ~/demo-kit/reset.sh` (in a terminal). It prints the reviewer's email
   and a new password **once** — put them straight into App Store Connect → App Review Information
   → Sign-in required. Then paste `reviewer-notes.template.md` (with `<DEMO_HOST>` filled in) into
   the notes.
5. **Before each submission and after each review**: `bash ~/demo-kit/reset.sh` again and update
   the password in App Store Connect.
6. **Check it the way App Review will**: install the TestFlight build on a device, enter
   `https://demo.<your domain>`, sign in with the reviewer account, open the Welcome page.

`prism status --prefix ~/PrismDemo/Host`, `prism logs --prefix ~/PrismDemo/Host`,
`~/PrismDemo/parachute/logs/demo-parachute.log` for diagnosis. To remove it all: `prism uninstall
--prefix ~/PrismDemo/Host --delete-data --yes`, `launchctl bootout gui/$(id -u)/local.prism-demo.parachute`,
delete the plist and `~/PrismDemo`, then the user.

## Comms sample inbox (the Comms app's review)

`content.mjs` also seeds what the Comms iPhone app shows: 8 fictional email conversations
(`email`-tagged vault notes under `Messages/Email/`: one-to-one, a group thread, a four-message
book-club thread, a reply by the account owner, four unread, a newsletter and a receipt that file
under Low Priority; timestamps are relative to the seed run) and people notes carrying the
correspondents' example.com addresses, so a thread links to a person. Why email only: Comms
projects chats (iMessage, WhatsApp, Telegram, groups, forums) only from a live bridge (Matrix or
BlueBubbles), and the demo has none; the one source built from plain vault notes is email
(`apps/server/src/comms/email.ts`). A chat-style sample would need a demo source in the server itself
(not done here).

- `install.sh` puts `COMMS_ENABLED=true`, `COMMS_EMAIL_ENABLED=true` and, explicitly,
  `COMMS_SEND_ENABLED=false`, `COMMS_EMAIL_SEND_ENABLED=false` into the demo's `config/.env`.
  `seed.mjs` refuses (like for a production port) when the demo `.env` switches on
  `COMMS_SEND_ENABLED`, `COMMS_EMAIL_SEND_ENABLED`, `BLUEBUBBLES_ENABLED`, `COMMS_NOTIFY_ENABLED` or
  an `ACTIONS_*_ENABLED` switch, or `OMNI_ENABLED` in any form but the one under "Omni" below. Nothing configures a Matrix account, BlueBubbles, a mail account or push.
- **What a reviewer sees when sending.** Every send path is gated on those switches. A reply or
  new message answers `403 send_disabled` ("Sending email is turned off on this server") and the
  thread's `capabilities.send` is `false`, so the app shows sending as unavailable; a reaction is
  refused (email has none); nothing is stored as sent and no socket is opened (the demo has no
  mail or bridge credentials to open one with). `apps/server/test/demo-server.test.ts` checks this
  against the real routes, with the fetch layer recording every host.
- **Comms is owner-only on the server** (`requireCommsOwner`), but the Prism reviewer is a workspace
  *member* (so account deletion can be tried). With `DEMO_COMMS_OWNER_LOGIN=1` in `demo.env`,
  `seed.mjs` (via `reset.sh`) also sets a password for the demo owner and prints it once, next to the
  reviewer's; use that login for the Comms submission. Default: off (the owner stays
  link-only, as above). The demo owner owns only sample data on an isolated host.

## Omni (the Omni app's review; opt-in, private repo only)

The Omni app is a remote for its owner's own AI agent (Hermes). The demo has no agent and no model:
`omni-agent.mjs` is a **scripted assistant** that speaks Hermes' API on `127.0.0.1:18642`, with
fictional people and fixed answers (`omni-content.mjs`), and says so in the chat.

- **Turn it on**: `DEMO_OMNI=1` and `DEMO_COMMS_OWNER_LOGIN=1` in `~/demo.env` (Omni, like Comms, is
  for the server's owner, so the review uses the owner login). Copy the engine beside the kit, once
  per kit update: `cp apps/server/scripts/lib/hermes-stub.ts apps/server/scripts/lib/hermes-stub-http.ts ~/demo-kit/`.
  Then `install.sh`, then `reset.sh`. Use a host bundle at least as new as the app build under review.
- **Nothing can leave.** `install.sh` writes `OMNI_EXECUTORS=off`, `OMNI_ACTION_APPROVALS=off` and
  `OMNI_COMMAND_APPROVALS=off`: the server refuses an approved draft before anything is claimed, and
  the app says "Sending is switched off on this server". `seed.mjs` and the assistant both refuse to
  run unless all three are off, the assistant's address is loopback on a port that is neither
  production's nor a real Hermes', no send script is configured, and both secrets are real ones.
- **`TRUST_LOCAL=true`** is written too: the assistant proposes its drafts over the server's loopback
  hooks, and a server with an `https` address refuses those (403) without it. What it opens: a process
  on the same Mac that holds one of the demo server's own secrets can act as the demo owner, over
  sample data. A request through the tunnel carries `CF-Connecting-IP` and is never local, so keep the
  server on 127.0.0.1 behind the tunnel. Turning Omni off again: remove the line from `config/.env`.
- **`OMNI_DEMO_SIGN_IN=true`** is written too: once the owner account has a signed-in device, a server
  asks that device to approve every new one, and a reviewer has none. With it, the password and the
  "Allow an app to sign in as you?" page are enough. What it opens: whoever has the demo owner's
  password can sign in, over sample data. The server ignores it unless every way of sending or running
  anything is off (`auth/device-confirm.ts` `demoSignIn`). Never set it on a real server.
- **What there is**: one meeting a day for four weeks, sample tasks, two drafts and two cards under
  Needs you, two routines (Morning brief, Weekly review) and two finished conversations. The assistant
  proposes an expired sample draft again; a discarded one stays gone until `reset.sh`.
- **State**: `~/PrismDemo/Host/data/omni-demo-agent.json` (moved to `backups/` by `reset.sh`), log
  `~/PrismDemo/Host/logs/omni-demo-agent.log`, launchd agent `local.prism-demo.omni-agent`.
- **Tests**: `apps/server/test/omni-demo-agent.test.ts` runs it behind the real gateway.

## What App Review sees

The app's first-run screen ("Enter your server") → `https://demo.<your domain>` → "Sign in to
Prism" → the server's sign-in page in a system sheet (email + password) → "Allow an app to sign in
as you?" → Approve → the workspace: a Welcome page with things to try, a "Launch plan" database
(table + board, four tasks), "A living workspace" (rich text, to-dos, a quote, code), two people,
two initiatives (another database) and meeting notes — all fictional. They can edit, comment,
create pages, search, see history and delete the account. They do not get the agent (server
owner only; see "Omni"), integrations, or push notifications (none configured on the demo server).

## First run on the Mini (2026-11-05)

Run over SSH as `prism-demo` with the user logged in at the console (its `gui/<uid>` domain
exists then). What it showed:
- stock Parachute does **not** honour `vault/config.yaml`'s port under the hub supervisor (the
  canonical-port rule above) — fixed with the placeholder row; the compat suite's own runs may
  have hit the same and fallen back to starting the vault itself;
- the stock CLIs need bun on the PATH, which a non-interactive shell lacks — `lib.sh` adds it;
- `launchctl bootout` returns while the job is still stopping: `install.sh` now waits for it
  before bootstrapping again (it used to skip the bootstrap and leave nothing running);
- `auth set-password` wrote an operator token with the demo hub's issuer (no rotation needed),
  `prism token mint` was accepted by the demo vault, the second user's launchd agents run;
- the tunnel: created with the owner's Cloudflare login (`cloudflared tunnel create prism-demo`,
  `tunnel route dns prism-demo demo.<domain>`); only the tunnel's credentials file — which can run
  that one tunnel and nothing else — was handed to the demo user, so the demo user never needs a
  Cloudflare login and the production tunnel's configuration is untouched.

<p align="center">
  <img src="https://img.shields.io/badge/status-public%20preview-orange" alt="Public preview" />
  <img src="https://img.shields.io/badge/host-Apple%20silicon%20Mac-black?logo=apple" alt="Apple-silicon Mac" />
  <img src="https://img.shields.io/badge/License-AGPL--3.0-blue" alt="License: AGPL-3.0" />
</p>

<h1 align="center">Prism</h1>

<p align="center"><strong>Your documents, messages, tasks, calendar and notes in one workspace — on your own Mac.</strong></p>

---

## What Prism is

Prism is a workspace you run yourself. Your data lives in a [Parachute](https://parachute.computer)
vault on your Mac; Prism is the server and apps on top of it.

- **Pages that work like Notion:** a block editor with live collaboration, comments and
  suggested edits, databases with table, board, calendar and gallery views, templates,
  version history, import and export.
- **Your inbound world in one place:** email, chat (Matrix bridges), calendar, meeting
  transcripts and tasks, pulled into the same vault and linked to the people involved.
- **Sharing on your terms:** invite people by link, share a page or a whole folder,
  publish a tag as a public wiki. Nobody else ever holds a key to your vault.
- **An agent that works inside it:** Claude, through Claude Code, can read and edit your
  workspace with the same permissions as the account it acts for.
- **On every screen:** the web app, the Prism Client for Mac, and the iPhone and iPad app.

## Status

Prism is a **public preview** (v0.9.6). It is for people who are comfortable installing
things but don't write code, and it is set up **by an agent**: you run
[Claude Code](https://claude.com/claude-code), and it walks you through every step while
Prism's in-app setup checklist ticks off what's done.

- **Host:** a Mac with Apple silicon, macOS 14 or newer. Intel, Linux and Windows come later.
- **Apps:** the web app, [Prism Client for Mac](https://github.com/omniharmonic/prism/releases/latest)
  (signed and notarized), and the [public TestFlight beta](https://testflight.apple.com/join/nY74zHwC)
  of Prism for iPhone and iPad.
- **Comms and Omni** (iPhone betas, both need a Prism Server): [Comms](https://testflight.apple.com/join/vVw4K48q)
  shows your conversations in one place; [Omni](https://testflight.apple.com/join/BXNUvYJd) is an early
  preview that also needs a Hermes agent you run yourself: once Prism runs, ask Claude Code to *"set up Omni"*.
  Their code: [comms-oss](https://github.com/omniharmonic/comms-oss), [omni-oss](https://github.com/omniharmonic/omni-oss).

## Get started

**1. Start with the Prism Server.** On a Mac with Apple silicon and macOS 14 or newer, open
Terminal and paste:

```bash
curl -fsSL https://prism.pub/install.sh | bash
```

It downloads the newest host bundle, checks its signature, unpacks it into `~/Prism` with the
setup skills beside it, and starts the setup. It never uses `sudo`. To look first: add
` -s -- --dry-run`, or read [the script](site/install.sh); its first lines say what is checked and what is not.

**2. Finish the setup, in one of two equal ways.** Answer its questions in Terminal: your email
address, whether to install Parachute (which keeps your notes), a password for it, and signing in.
Or let [Claude Code](https://claude.com/claude-code) walk you through it:

```bash
cd ~/Prism && claude "set up Prism"
```

You can stop anywhere; paste the first line again to go on.

**3. Add the apps you want, in any order.** [Download page](https://prism.pub/download/)

| App | Needs |
|---|---|
| Prism, the workspace ([Mac](https://github.com/omniharmonic/prism/releases/latest), [iPhone and iPad](https://testflight.apple.com/join/nY74zHwC), or any browser) | a Prism Server |
| Comms, all your conversations ([iPhone](https://testflight.apple.com/join/vVw4K48q)) | a Prism Server with messaging turned on |
| Omni, your personal agent ([iPhone and iPad](https://testflight.apple.com/join/BXNUvYJd)) | a Prism Server, a Hermes agent you run, and an AI model |
| Minutes, meeting notes ([Mac](https://github.com/omniharmonic/minutes-releases/releases/latest), [iPhone](https://testflight.apple.com/join/jWJ68SJV)) | nothing |

`prism status`, and the setup checklist in the app, show what each app still needs.

**By hand:** download `prism-host-*-darwin-arm64.tar.gz` and `SHA256SUMS` from the newest
*Prism host* [release](https://github.com/omniharmonic/prism/releases), then
`shasum -a 256 -c SHA256SUMS`, `tar xzf` it, and run
`./prism-host-*/bin/prism setup --owner-email you@example.com`.

### What the setup does

The `prism-setup` skill runs `prism setup`, one resumable command: the vault, the server's
secrets, the vault's tag schemas, starting the server under launchd, your first sign-in, the
Mac and phone apps, and (optionally) reaching Prism from outside your Mac and connecting your
inboxes. Each step checks before it acts, so you can stop and resume at any time. Prism runs on
a [Parachute](https://parachute.computer) vault; the agent installs Parachute with your
permission when the setup asks for it. The details are in
[`docs/host-bundle.md`](docs/host-bundle.md) and [`docs/onboarding.md`](docs/onboarding.md).

**Updating:** paste the same install line again. It asks first, checks the release's signature and
checksum, keeps a backup, and goes back if the new version does not come up healthy. In versions
after 0.9.6, `prism update` does the same (`prism update --check` only looks).

### Feedback

Something broken, unclear or missing? Open an issue: [Prism](https://github.com/omniharmonic/prism/issues)
(the server and the setup too), [Comms](https://github.com/omniharmonic/comms-oss/issues),
[Omni](https://github.com/omniharmonic/omni-oss/issues). Security problems: see [SECURITY.md](SECURITY.md).

## For developers

```bash
npm run check                       # type checks + static guards (what CI runs first)
cd apps/server && npm test          # the server suite
npm run dev -w @prism/web           # the web app with hot reload
```

| Path | What it is |
|---|---|
| `packages/core` | The shared React UI: editor, renderers, databases, stores |
| `apps/server` | Prism Server: auth, the permission gateway, collaboration, ingest, MCP |
| `apps/web` | The web app (PWA), and the page the native apps load |
| `apps/client` | Prism Client: the thin Tauri shell for macOS and iOS |
| `apps/desktop` | The legacy desktop app (kept as a rollback path only) |

How it all fits together, and the rules every change follows:
[`docs/engineering/reference.md`](docs/engineering/reference.md).

## Licence

Prism is free and open-source software under the [GNU Affero General Public License v3.0](./LICENSE.md)
(`AGPL-3.0-only`). Use it, study it, change it and share it. If you run a changed copy for other
people over a network, offer them its source too: set `PRISM_SOURCE_URL` and every server links to
it. See [NOTICE.md](./NOTICE.md) for the copyright notice, earlier versions, and how Prism works
with [Parachute](https://github.com/ParachuteComputer) (also AGPL-3.0, a separate program).

## Credits

Built by Benjamin Gleason Ross ([@omniharmonic](https://github.com/omniharmonic)), on
[Parachute](https://parachute.computer), [Tauri](https://tauri.app),
[TipTap](https://tiptap.dev), [Yjs](https://yjs.dev) and [Hocuspocus](https://tiptap.dev/hocuspocus),
with [Claude Code](https://claude.com/claude-code).

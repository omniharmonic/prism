---
name: Prism Setup — Omni
description: "Set up Omni, the app for a personal agent, on a Prism server: install a Hermes agent on the same Mac, add the Omni plugins from the omni-oss repository, connect the two, and sign in the Omni app. Use when the person asks for Omni, or when the checklist's Omni entry says it is not set up."
version: 0.1.0
---

# Prism Setup — Omni

Omni is an app for iPhone and iPad (and Mac, built from source) that talks to an agent **you run
yourself**: [Hermes](https://github.com/NousResearch/hermes-agent), on the same Mac as Prism.
Prism sits between them. It signs the app in, and anything the agent wants to send to another
person waits in the app until the owner approves that exact draft.

This is an **early preview**, the most involved of the four apps. Say so, and say what it needs:

- a working Prism server (`prism setup` finished, including the `reachable` step for a phone);
- a model for Hermes: an API key or subscription with a model provider, or a local model;
- about 30 minutes.

Installing Hermes downloads and runs its installer, and gives an agent access to this Mac. Get a
clear yes before you start. Keys and passwords are typed by the person in Terminal, never in chat.

## Steps

1. **Hermes.** If `~/.hermes` is missing, the person runs the installer from Hermes' own README
   (<https://github.com/NousResearch/hermes-agent#quick-install>) and picks a model. Check:
   `hermes doctor`, then a first answer in `hermes`.
2. **The Omni plugins.** Beside this repository:

   ```bash
   git clone https://github.com/omniharmonic/omni-oss.git
   cd omni-oss/agent
   python3 -m pip install --user pyyaml
   cp config/identity.example.yaml config/identity.yaml   # fill in with the person
   python3 hermes/install.py                              # shows every change
   python3 hermes/install.py --apply                      # after their yes
   hermes config set platform_toolsets.api_server '["omni-full", "omni"]'
   ```

3. **Connect the two.** From this repository. The script makes the two shared secrets, writes
   them into both `.env` files and never prints them:

   ```bash
   python3 .claude/skills/prism-setup-omni/link-hermes.py           # names what it would change
   python3 .claude/skills/prism-setup-omni/link-hermes.py --apply
   "$HOME/Library/Application Support/Prism/Host/bin/prism" restart
   hermes gateway install      # keeps Hermes running; `hermes gateway restart` if it already is
   ```

4. **Check.** `curl -s http://127.0.0.1:8642/health` answers, and Hermes' log
   (`~/.hermes/logs/agent.log`) says `omni-bridge: ACTIVE`. If it says anything else about
   omni-bridge, read that line: it names what is missing, and Omni refuses to act until it is fixed.
5. **The app.** The person installs Omni from
   [TestFlight](https://testflight.apple.com/join/BXNUvYJd), enters this server's https address and
   signs in as the **owner** (Omni is for the owner only). The checklist's Omni entry turns ready.

## What is off, and stays off

Nothing is sent to anyone after these steps. Sending email from Omni needs its own adapter and
switch; see "Set up the agent" in the
[omni-oss README](https://github.com/omniharmonic/omni-oss#set-up-the-agent). Turn on a way to send
only when the person asks for exactly that.

## Two rules

- `link-hermes.py` sets `TRUST_LOCAL=true`, because Hermes calls Prism on this Mac. That is safe
  only while the outside world reaches Prism through a proxy that marks its requests (`prism reach`,
  a Cloudflare tunnel). Never forward the raw port, and never set `BIND_HOST` to a network address.
- Never print, copy or ask for the values in either `.env`.

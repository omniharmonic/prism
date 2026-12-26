# The limited connector (`/mcp/limited`)

Connect an AI app such as Claude to **part** of your vault: you add one address in the app, sign in once,
and it sees only the note types you chose. Off by default.

```
Claude  ──sign-in (OAuth, PKCE)──►  Prism: consent, tokens
        ──MCP request────────────►  Prism  ──same request, limited key──►  Parachute's own /mcp
```

**The vault enforces the limit, not Prism.** Prism handles the sign-in and passes each request on with a
Parachute key that is limited to types. It never uses its own whole-vault key here, and it adds nothing to
the answers. The app gets the vault's own tools (`query-notes`, `vault-info`, …).

## Set it up

You need Parachute 0.9 or later, and `APP_ORIGIN` must be an https address the app can reach.

1. In Parachute, create an access key limited to the types you want to share: `POST /account/keys` on its hub with
   `{"name": "…", "vault": "default", "can": "read", "types": ["work"], "kind": "agent"}`.
2. Save it on the Prism Server in a file only that user can read:
   `chmod 600 ~/.prism/limited.key`. Do not paste it anywhere else.
3. Set, and restart the server:

   | Setting | Meaning |
   |---|---|
   | `LIMITED_CONNECTOR_KEY_FILE` | full path of the key file. Empty = the connector is off (404) |
   | `LIMITED_CONNECTOR_LABEL` | what it opens, in your words, for the consent page: "your work notes" |
   | `LIMITED_CONNECTOR_REDIRECT_URIS` | optional: exact https return addresses of other apps, comma-separated |

4. In Claude: **Settings → Connectors → Add custom connector**, address `https://<your Prism address>/mcp/limited`.
   Prism asks for your password and names what the app will be able to do. For Claude Code:
   `claude mcp add --transport http notes https://<your Prism address>/mcp/limited`, then `/mcp`.

See and end connections at `https://<your Prism address>/auth/limited`. Ending one works on the app's next request.

**Remove the app's old whole-vault connection too.** This adds a limited way in; it does not close one that exists.

## What it accepts

- **Who can connect:** only the server owner, with the account password each time.
- **Where a sign-in may go:** Claude's own address, an app on your own computer (`http://localhost` or
  `127.0.0.1`, path `/callback`), and the addresses you list. Anything else is refused at registration.
- **The key:** refused, with 503, if it is missing, readable by others, behind a link, expired, has admin rights,
  is limited by tags instead of types, or is not limited at all. The reason is in the server's log and on the
  connections page. The file is read on every request, so replacing it needs no restart.
- **Tokens:** access 1 hour; refresh replaced at each use, 90 days unused, a year at most. Only hashes are stored.
  An old refresh token that turns up later ends the connection. They open nothing but `/mcp/limited`.
  Changing your password does not end connections (nor your devices); end them on the connections page.
- **Limits:** `MCP_RATE_PER_MINUTE` per connection, `MCP_AUTH_FAILURES_PER_10MIN` per address, 8 MB per request.

## What it does not do

- It limits by **type**. A shared note that quotes something private is shared with the quote in it.
- What an app has already read stays with that app's provider.
- One key for every connection: two apps with different limits need two servers.
- Prism's comments, suggestions and live editing are not available here; use [`/mcp`](mcp-access.md) for those.
- An app on your own computer is not verified: another program there could call itself Claude. The consent page
  says so when the sign-in goes to this computer.

## Standards

MCP authorization (2026-07-28), OAuth 2.1 with PKCE S256, RFC 9728 (resource metadata), RFC 8414 (server
metadata), RFC 7591 (registration, stateless: the client id carries what was registered, signed), RFC 8707
(`resource`), RFC 9207 (`iss`), RFC 7009 (revocation). Client ID metadata documents are not supported, and not advertised.

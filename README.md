# AirSend IMAP API

Mail backend for AirSend: IMAP/SMTP over a REST API, a real-time event stream,
web push, and an MCP server so AI assistants can work with a mailbox.
Powered by Enjoys.

## Run

```bash
cp .env.example .env     # then fill in the secrets
bun install
bun run dev              # or: bun run build && bun run start
```

Docker: `docker build -t airsend-imap-api .` and run it with the same settings
as environment variables. The health check is `GET /health`.

## Real-time events

`GET /api/v1/imap/stream` is a Server-Sent Events stream (send the login JWT
as the `access_token` cookie, or as `?token=` from an `EventSource`). Events:

| Event | When |
| --- | --- |
| `connected` | The stream is open. |
| `mailbox:change` | New mail: `{ path, newCount, unreadCount, totalCount, messages: [{ uid, from, subject, date }] }` |
| `mailbox:expunge` | Messages were removed from a folder. |
| `message:flags` | Read, flagged or other flags changed. |
| `quota:update` | Storage use changed. |
| `sync:start`, `sync:folder`, `sync:complete` | Progress of `GET /sync-all`. |
| `job:status` | A background job you started (`/dispatch-job`, empty folder, mark all) changed state. |
| `warning` | Something failed; `retry: true` means reconnect later. |

## Conversations (threads)

| Call | What it does |
| --- | --- |
| `GET /api/v1/imap/threads?folder=INBOX&page=1&limit=25` | Conversations in a folder, newest activity first. Also `unread=true`, `includeSent=true` (fold in your replies), `window=500` (how many recent messages to thread, max 2000). |
| `GET /api/v1/imap/threads/:uid?folder=INBOX` | Every message of the conversation that message belongs to, oldest first, including your replies in Sent (`includeSent=false` to skip). |

Threading works on any IMAP server and uses the best the server offers, in
this order: its own thread ids (RFC 8474 `OBJECTID`, Gmail `X-GM-THRID`),
server-side `THREAD=REFERENCES` (RFC 5256), then the `Message-ID`,
`In-Reply-To` and `References` headers, with a subject fallback for replies
that lack them. The response's `source` says which one was used. When
replying, pass the parent's `references` to `send-email` along with
`replyToMessageId` so the reply stays in the thread.

## Sign in with Google or Microsoft

Gmail and Microsoft 365 no longer accept passwords over IMAP. Send the
browser to `GET /oauth/mail/google/start` or `GET /oauth/mail/microsoft/start`
(optionally `?redirect=<frontend URL>` on an allowed origin). After consent
the server logs in to the mailbox with the token (XOAUTH2), creates or updates
the account, sets the usual `access_token` cookie and redirects to the
frontend with `#token=…&mid=…&email=…&provider=…` (or `#error=…`). Tokens are
refreshed automatically. Configure the provider ids and redirects in `.env`
(see `.env.example`). Password login for such an account answers with a
message to use the provider button instead.

## Mail operations worth knowing

- **Delete moves to Trash.** `DELETE /emails` moves messages to the server's
  Trash folder (RFC 6154 `\Trash`). It deletes permanently with
  `permanent=true`, inside Trash, or when the account has no Trash folder;
  the response says which (`permanent`, `trash`).
- **Drafts.** `POST /drafts` saves a draft (same body as `send-email`; `to` and
  body may be empty) to the Drafts folder; `PUT /drafts/:uid` replaces one.
  `send-email` with `draftUid` removes the draft once the mail is sent.
- **Searching several folders.** `POST /search-emails` with `folders: ["INBOX", …]` searches them all in one
  request. Each email carries its `folder`; `folders` and `failedFolders` list what was and was not searched.
- **Sorting.** `GET /emails` and `search-emails` take `sort=date|arrival|from|subject|size|to`
  and `order=asc|desc`, using server-side `SORT` (RFC 5256) when available.
- **Replies.** `send-email` with `replyTo: { folder, uid, kind? }` (`kind`
  `reply` or `forward`) lets the server read the original's Message-ID and
  References, so the reply threads correctly, and flags the original
  `\Answered` or `$Forwarded`. Email listings include `in_reply_to` and
  `references`, so clients can group conversations themselves.
- **Accounts.** `POST /accounts/test` checks IMAP/SMTP settings without saving
  (`skipSmtp: true` for IMAP only); `PATCH /accounts/:id` changes the display
  name, SMTP settings or stored IMAP password (checked against the server
  first); `DELETE /accounts/:id` removes the account and everything stored for
  it, not the mailbox itself. `POST /accounts` signs in to another account,
  like `/validate`.
- **Calendar sending.** `POST /calendar/use-account-smtp` with `{ calendarId }` gives
  that calendar the account's own SMTP server (tested first by the calendar server). The
  password goes server to server and never reaches the browser. Needs `CALENDAR_API_URL`
  (the calendar server's address); Google and Microsoft sign-ins cannot share their login.
- **Preferences.** `GET /preferences` returns `{ settings, revision }`: every web app
  setting of the account, one row per account in `account_preferences` (jsonb).
  `PATCH /preferences` with `{ "settings": { "general": { "density": "compact" } } }`
  changes only the keys it is given; `null` removes a key and lists are replaced
  whole. Other open devices get a `preferences:change` event on the stream.
- **Settings.** `GET/PATCH/PUT /settings/general|mail` keep web app settings
  per account (unknown keys are rejected); `GET/PUT /settings/rules` stores the
  mail rules list.
- **Account setup** only connects to public mail servers on standard ports
  unless `MAIL_HOST_POLICY` / `MAIL_ALLOWED_PORTS` say otherwise.
- **Credentials** are stored with AES-256-GCM under `ENCRYPTION_KEY`; older
  values are re-encrypted automatically at startup. Back the key up.

## Upgrading the database

`APP_ENV=DEV` updates the schema automatically. Elsewhere run the migration in
`src/factory/migrations` after building:

```bash
bun run build
npx typeorm migration:run -d build/app/config/Datasource.js
```

The migrations add the mail OAuth columns, threading headers on stored
messages, the `user_settings` and `account_preferences` tables, makes `email_connections.imap_username` unique
ignoring case (it stops and lists any logins that differ only by case, so you
can merge them first), widens `mailboxes.uid_next` to bigint, adds
`mailboxes.synced_modseq` and `oauth_grants.redirect_uri_explicit`, and makes
push subscriptions unique per account and browser.

## MCP server

AirSend Mail speaks the [Model Context Protocol](https://modelcontextprotocol.io)
over Streamable HTTP, so assistants such as Claude, Cursor and VS Code can read,
search, organise and send mail for one account.

- **Endpoint:** `POST https://<your-host>/mcp` (stateless; `GET` returns 405)
- **Server name:** `airsend-mail`, version from `package.json`
- **Everything acts as the signed-in user**, on that user's mailbox only.

### 1. Create an access token

Sign in as usual to get a login JWT, then create a token for the assistant.
The token is shown once, so copy it straight away.

```bash
curl -X POST https://<your-host>/api/v1/imap/mcp-tokens \
  -H "Authorization: Bearer <login JWT>" \
  -H "Content-Type: application/json" \
  -d '{"name": "Cursor on my laptop", "expiresInDays": 90}'
# => { "result": { "id": 3, "prefix": "asm_k2Vx", "token": "asm_…", "expiresAt": "…" } }
```

| Call | What it does |
| --- | --- |
| `POST /api/v1/imap/mcp-tokens` | Create a token. `name` is required; `expiresInDays` is 1 to 365, default 90. Up to 20 tokens per account. |
| `GET /api/v1/imap/mcp-tokens` | List your tokens (name, prefix, expiry, last used). Never the token itself. |
| `DELETE /api/v1/imap/mcp-tokens/:id` | Revoke a token at once. |

Only a hash of each token is stored. A token works on `/mcp` only and cannot
create other tokens. The login JWT is also accepted on `/mcp`.

`/mcp` and the OAuth routes are exempt from the production `api_key` header
check, because AI clients cannot send it. They have their own authentication.

### 2. Connect a client

**Claude Code**

```bash
claude mcp add --transport http airsend-mail https://<your-host>/mcp \
  --header "Authorization: Bearer asm_…"
```

**Cursor** - `.cursor/mcp.json`

```json
{
  "mcpServers": {
    "airsend-mail": {
      "url": "https://<your-host>/mcp",
      "headers": { "Authorization": "Bearer asm_…" }
    }
  }
}
```

**VS Code** - `.vscode/mcp.json` (asks for the token instead of storing it)

```json
{
  "inputs": [
    { "id": "airsend-token", "type": "promptString", "description": "AirSend MCP token", "password": true }
  ],
  "servers": {
    "airsend-mail": {
      "type": "http",
      "url": "https://<your-host>/mcp",
      "headers": { "Authorization": "Bearer ${input:airsend-token}" }
    }
  }
}
```

**Claude Desktop** - through the `mcp-remote` bridge, in `claude_desktop_config.json`

```json
{
  "mcpServers": {
    "airsend-mail": {
      "command": "npx",
      "args": ["-y", "mcp-remote", "https://<your-host>/mcp", "--header", "Authorization:${AUTH_HEADER}"],
      "env": { "AUTH_HEADER": "Bearer asm_…" }
    }
  }
}
```

**claude.ai and ChatGPT** connect with OAuth, with no token to copy. Add a custom
connector, give it `https://<your-host>/mcp` and sign in when asked. See below.

### Connecting with OAuth (claude.ai, ChatGPT)

The server is its own OAuth 2.1 authorization server, so MCP clients find
everything from the URL alone:

1. The client calls `/mcp` and gets `401` with a `WWW-Authenticate` header that
   points at `/.well-known/oauth-protected-resource/mcp`.
2. It reads `/.well-known/oauth-authorization-server`, then registers itself at
   `POST /oauth/register` (dynamic client registration).
3. It opens `/oauth/authorize` in the browser. The user signs in with their
   **mailbox email and password** and approves.
4. The client trades the code at `POST /oauth/token` (PKCE `S256` is required).
   It gets a 1 hour access token and a 30 day refresh token, rotated on every use.

| Endpoint | Purpose |
| --- | --- |
| `/.well-known/oauth-protected-resource[/mcp]` | RFC 9728 resource metadata |
| `/.well-known/oauth-authorization-server` | RFC 8414 server metadata |
| `POST /oauth/register` | RFC 7591 dynamic registration (public clients; 30 per hour per IP) |
| `GET/POST /oauth/authorize` | Sign-in and consent page |
| `POST /oauth/token` | `authorization_code` and `refresh_token` grants |

Safety built in: redirect URIs must match a registered one exactly (https, or
http on localhost); an unregistered one is shown as an error and never redirected
to. The page shows the app name and where you will be sent back to. Codes live 5
minutes and work once; reusing a code or a refresh token revokes everything that
app holds for the account. Five wrong passwords lock an account for 15 minutes
(counted per process). The sign-in page cannot be framed and is never cached.

Each connected app appears in `GET /api/v1/imap/mcp-tokens` with `viaOAuth: true`.
`DELETE /api/v1/imap/mcp-tokens/:id` on it disconnects the app for good.

**Set `MCP_PUBLIC_URL`** (for example `https://imap-api.example.com`) if the
server sits behind a proxy or its public address differs from `APP_URL`. It
becomes the OAuth issuer and appears in every discovery document, and it must be
the address clients really use. Outside `APP_ENV=DEV` it defaults to `APP_URL`.

### What the assistant gets

**Tools**

| Tool | Purpose |
| --- | --- |
| `get_profile`, `get_quota` | Account and storage |
| `list_mailboxes` | Folders with unread and total counts |
| `list_emails`, `list_unseen_emails`, `search_emails` | Find messages |
| `get_email_body`, `get_email_headers` | Read one message |
| `send_email` | Send mail (rate limited, confirm first) |
| `set_email_flags`, `move_emails`, `copy_emails` | Organise |
| `delete_emails` | **Permanent** delete, skips Trash |
| `get_automatic_replies`, `update_automatic_replies` | Out-of-office responder |

**Resources:** `mail://mailboxes` (folders) and `mail://folders/{folder}/messages/{uid}`
(one message; the folder is URL-encoded). The 25 newest inbox messages are listed.

**Prompts:** `summarize_unread`, `triage_inbox`, `find_emails`, `draft_reply`.

### Limits

Per signed-in user, counted per process (with `CLUSTERS=true` each worker keeps
its own count):

| Setting | Default | Meaning |
| --- | --- | --- |
| `MCP_RATE_LIMIT_PER_MINUTE` | 120 | All MCP requests; over the limit gets HTTP 429 with `Retry-After` |
| `MCP_SEND_LIMIT_PER_HOUR` | 20 | Emails sent through `send_email` |

### Adding a tool

Tools reuse the existing `(req, res)` service handlers, so REST and MCP share
one code path. Add an entry to [src/mcp/tools.ts](src/mcp/tools.ts) with a zod
input schema, the handler to call and a `request` function that maps the
arguments onto the query, body and params that handler reads.

### Database

The `mcp_tokens`, `oauth_clients` and `oauth_grants` tables are created automatically when `APP_ENV=DEV` (TypeORM
`synchronize`). In any other environment create it yourself first:

```sql
CREATE TABLE mcp_tokens (
  id serial PRIMARY KEY,
  connection_id integer NOT NULL REFERENCES email_connections(id) ON DELETE CASCADE,
  name varchar(100) NOT NULL,
  token_hash varchar(64) NOT NULL,
  token_prefix varchar(16) NOT NULL,
  client_id varchar(64),            -- set when an OAuth app holds the token
  expires_at timestamp,
  last_used_at timestamp,
  created_at timestamp NOT NULL DEFAULT now()
);
CREATE INDEX ON mcp_tokens (connection_id);
CREATE UNIQUE INDEX ON mcp_tokens (token_hash);

CREATE TABLE oauth_clients (
  id serial PRIMARY KEY,
  client_id varchar(64) NOT NULL,
  client_name varchar(200) NOT NULL,
  redirect_uris text NOT NULL,
  created_at timestamp NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX ON oauth_clients (client_id);

CREATE TABLE oauth_grants (
  id serial PRIMARY KEY,
  kind varchar(10) NOT NULL,
  token_hash varchar(64) NOT NULL,
  client_id varchar(64) NOT NULL,
  connection_id integer NOT NULL REFERENCES email_connections(id) ON DELETE CASCADE,
  redirect_uri varchar(2048),
  code_challenge varchar(128),
  scope varchar(100) NOT NULL DEFAULT 'mail',
  expires_at timestamp NOT NULL,
  used_at timestamp,
  created_at timestamp NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX ON oauth_grants (token_hash);
CREATE INDEX ON oauth_grants (client_id);
CREATE INDEX ON oauth_grants (connection_id);
```

<div align="center"><img width="495" height="174" alt="Bee Rounded@2x" src="https://github.com/user-attachments/assets/d24ad62a-aad7-487a-a634-efde561194fe" />
</div>

<h1 align="center">
  CLI Client for Bee AI
</h1>

<div align="center">

[🌐 **Website**](https://bee.computer) • [📱 **iOS App**](https://apps.apple.com/us/app/bee-your-personal-ai/id6480349491) • [🤖 **Android App**](https://play.google.com/store/apps/details?id=com.bee.android&hl=en_US) • [🧩 **Agent Skill**](https://github.com/bee-computer/bee-skill)

</div>

CLI client for [Bee](https://www.bee.computer/) — the wearable AI that captures your conversations and learns about you.

> [!IMPORTANT]
> To use the CLI, you must have the latest Bee app installed and enable Developer Mode by tapping the app version 5 times in Settings.

## How does it work?

Bee is an **encrypted** wearable personal AI device that sits quietly in the background, capturing your conversations and experiences throughout the day. It records and encrypts your data making it available only to you. Then inside of the secure compute units it transforms ambient context into:

- **Conversation transcripts** with speaker identification
- **Daily summaries** of your activities and discussions
- **Facts** — things Bee learns and remembers about you
- **Todos** — action items extracted from your conversations
- **Personal insights** and patterns over time

Bee understands 40+ languages, features 14-day battery life, and works with the iOS app to give you a searchable, AI-powered memory of your life.

## Why Bee CLI?

The Bee CLI exports your personal data as markdown files, making it available to:

- **AI agents**: Give Claude, GPT, or other assistants your personal context so they can help you more effectively
- **Local search**: Use grep, ripgrep, or your editor to search across all your conversations
- **Backup**: Keep a portable, offline copy of your Bee data
- **Custom integrations**: Build workflows with your conversation history, facts, and todos

## Use Bee with AI assistants (MCP)

The Bee CLI is also a [Model Context Protocol](https://modelcontextprotocol.io) server, so assistants like Claude and Codex can read your Bee context — search conversations, look up facts and todos, fetch daily summaries — directly, with your data staying on your machine.

Connect it to a client in one step:

```bash
bee mcp connect claude          # Claude Desktop (one-click install)
bee mcp connect claude-code     # Claude Code (CLI)
bee mcp connect codex           # Codex
bee mcp status                  # show what's connected
bee mcp disconnect claude-code  # remove
```

The server authenticates with your existing Bee login — no extra tokens to manage. To run it yourself (for another MCP client, or to debug), use one of the transports directly:

```bash
bee mcp serve                   # stdio JSON-RPC (what the connectors launch)
bee mcp serve-http [--port N]   # local HTTP, 127.0.0.1, bearer-token auth
```

> [!NOTE]
> `serve-http` binds to localhost only and requires an auth token, supplied with `--token` or the `BEE_MCP_HTTP_TOKEN` environment variable (at least 32 characters). Clients send it as `Authorization: Bearer <token>`.

Every read, search, and manage capability below is exposed as an MCP tool (`bee_search`, `bee_list_facts`, `bee_get_daily_summary`, …), so the CLI and your assistant work from the same data.

For Bee test users, the thread tools let an assistant chat with the Bee agent: `bee_create_thread`, `bee_send_thread_message`, `bee_wait_thread`, `bee_list_threads`, `bee_get_thread_messages`, and `bee_abort_thread`. Send tools attach local files (`file_paths`) or inline base64 files (`inline_files`). They wait up to `timeout_seconds` (default 45, under the roughly 60-second limit many MCP clients put on a tool call; `0` sends without waiting). Every result has `status`, `thread_id`, `message_id`, and (for sends) `client_message_id` at the top level. When `status` is `pending`, call `bee_wait_thread` with those ids to keep waiting. If `message_id` is null, Bee did not confirm the send in time. Call the send tool again with the same `client_message_id`; that resumes the message and never sends it twice. If a tool call is cut off, `bee_wait_thread` with just the `thread_id` resumes the wait, and `bee_list_threads` finds a new thread.

## Installation

Install from npm:

```bash
npm install -g @beeai/cli
```

Or download the latest release from the releases page or build from source.

## Usage

```bash
bee <command> [options]
```

## Library (Node)

You can also import a small library wrapper that shells out to the `bee` binary
and uses the JSON output flags. This runs in Node.js. Ensure `bee` is on your
`PATH`, or pass a custom `command` path when creating the client.

```ts
import { createBeeClient } from "@beeai/cli/lib";

const bee = createBeeClient();
const profile = await bee.api.me();

// Test users: chat with the Bee agent; keep waiting while status is "pending".
type Answer = { status: string; thread_id: string; message_id: string; text?: string };
let answer = await bee.api.threads.create<Answer>({ text: "Plan my day", timeout: 120 });
while (answer.status === "pending") {
  answer = await bee.api.threads.wait<Answer>(answer.thread_id, { after: answer.message_id });
}

const stream = bee.sse.streamJson({ types: ["new-utterance"] });
for await (const event of stream.events) {
  console.log(event.data);
}
```

## Commands

By default, data commands return markdown. Use `--json` to print raw JSON.

- `login` - Log in interactively, with `--token <token>` / `--token-stdin`, or via proxy with `--proxy <url|socket>`. Use `--no-wait` to print the authentication link and exit immediately instead of polling for approval (useful for agents/automation; finish later with `bee status` or by re-running `bee login`).
- `status` - Show current authentication status.
- `logout` - Log out and clear stored credentials.

- `me` - Fetch your user profile. Use `--json` for JSON output.

- `today` - Fetch today's brief (calendar events and emails). Use `--context` for Bee wearable context (daily summary, active todos, notes, conversations) instead, and `--json` for JSON output.

- `now` - Fetch conversations from the last 10 hours with utterances. Use `--json` for JSON output.

- `activity` - Show recent activity across conversations, summaries, notes, todos, and insights. Options: `--limit N`, `--json`.

- `changed` - Fetch recent changes (defaults to last 24 hours). Use `--cursor <cursor>` and `--json` for JSON output.

- `stream` - Stream real-time events. Options: `--types <list>`, `--json`, `--agent`, `--webhook-endpoint <url>`, `--webhook-body <template>`.

- `facts` - Manage your facts (things Bee remembers about you).
  - `facts list` - List facts. Options: `--limit N`, `--cursor <cursor>`, `--unconfirmed`, `--json`.
  - `facts get <id>` - Get a specific fact. Options: `--json`.
  - `facts create --text <text>` - Create a new fact. Options: `--json`.
  - `facts update <id>` - Update a fact. Options: `--text <text>` (when omitted, the existing text is preserved), `--confirmed <true|false>`, `--json`.
  - `facts confirm <id>` - Confirm a fact (sets `confirmed=true`) while preserving its existing text. Options: `--json`.
  - `facts delete <id>` - Delete a fact. Options: `--json`.
  - `facts search --query <text>` - Search saved facts. Options: `--limit N`, `--json`.

- `todos` - Manage your todos.
  - `todos list` - List todos. Options: `--limit N`, `--cursor <cursor>`, `--json`.
  - `todos get <id>` - Get a specific todo. Options: `--json`.
  - `todos create --text <text>` - Create a new todo. Options: `--alarm-at <iso>`, `--json`.
  - `todos update <id>` - Update a todo. Options: `--text <text>`, `--completed <true|false>`, `--alarm-at <iso>`, `--clear-alarm`, `--json`.
  - `todos complete <id>` - Mark a todo complete. Options: `--json`.
  - `todos delete <id>` - Delete a todo. Options: `--json`.
  - `todos suggestions` - List pending Bee-suggested todos. Options: `--limit N`, `--json`.
  - `todos accept-suggestion <id>` - Accept a suggested todo, turning it into a real todo. Options: `--json`.
  - `todos dismiss-suggestion <id>` - Dismiss a suggested todo. Options: `--json`.

- `conversations` - Access your recorded conversations.
  - `conversations list` - List conversations. Options: `--limit N`, `--cursor <cursor>`, `--json`.
  - `conversations get <id>` - Get a specific conversation with full transcript. Options: `--json`.
  - `conversations transcript <id>` - Get just the transcript utterances. Use `--since <epochMs>` to return only utterances spoken at or after a given time (epoch milliseconds) — handy for polling a live transcript for just the new utterances. Options: `--since <epochMs>`, `--json`.
  - `conversations related <id>` - Find conversations related to one. Options: `--limit N`, `--json`.

- `daily` - Access daily summaries of your activity.
  - `daily list` - List daily summaries. Options: `--limit N`, `--cursor <cursor>`, `--json`.
  - `daily get <id>` - Get a specific daily summary. Options: `--json`.
  - `daily find <YYYY-MM-DD>` - Find the daily summary for a date. Options: `--json`.

- `journals` - Access your journals.
  - `journals list` - List journals. Options: `--limit N`, `--cursor <cursor>`, `--json`.
  - `journals get <id>` - Get a specific journal. Options: `--json`.
  - `journals search --query <text>` - Search voice notes / journal entries. Options: `--limit N`, `--json`.

- `insights` - Access Bee's insights about you.
  - `insights list` - List recent insights. Options: `--limit N`, `--cursor <cursor>`, `--json`.
  - `insights get <id>` - Get a specific insight. Options: `--json`.

- `locations` - Access where you've been.
  - `locations clusters` - Show places grouped by visit frequency. Options: `--limit N`, `--min-visits N`, `--visits`, `--json`.
  - `locations recent` - Show recent individual visits. Options: `--from <date>`, `--to <date>`, `--limit N`, `--json`.
  - `locations current` - Show your latest known location. Options: `--json`.

- `photos` - Access photos synced from your photo gallery.
  - `photos list` - List photos, newest first. Options: `--daily-id N`, `--date YYYY-MM-DD`, `--limit N`, `--json`.
  - `photos get <id>` - Download one photo. Options: `--output <path>`, `--json`.

- `search` - Search your Bee data.
  - `search --query <text>` - Keyword search (default) across conversations, daily summaries, and facts. Scope with `--filter conversations|daily|facts|all` and order with `--sort relevance|mostRecent`. Use `--neural` for semantic conversation search (conversations only; `--filter`/`--sort` do not apply). Bound either mode by time with `--since`/`--until` (epoch milliseconds). Options: `--limit N`, `--json`.

- `threads` - Chat with the Bee agent in threads (Bee test users only).
  - `threads list` - List threads with their id, name, and state (`idle` or `running`). Options: `--json`.
  - `threads create --text <text>` - Start a new thread with a first message and wait for the answer. Options: `--photo <path>` and `--file <path>` (repeatable; uploaded first, max 20 per message, 25 MB each), `--timeout <duration>`, `--client-message-id <id>`, `--json`.
  - `threads send <thread-id> --text <text>` - Send a message to an existing thread and wait for the answer. Same options as `create`.
  - `threads wait <thread-id>` - Keep waiting for the answer. Waits after the thread's latest user message, or after `--after <message-id>`. Options: `--after <message-id>`, `--timeout <duration>`, `--json`.
  - `threads messages <thread-id>` - Show the thread's messages, oldest first. Options: `--limit N` (latest N), `--json`.
  - `threads abort <thread-id>` - Stop the agent's current work on the thread. Options: `--json`.

  `--timeout` bounds the whole send and wait, e.g. `30s`, `5m`, or `1h` (a bare number is seconds). It defaults to `90s`, and `0` sends without waiting. Server waits, HTTP timeouts and retries all end by the deadline. The only exception is the send itself: it always gets at least 10 seconds, so `0` still delivers the message. Uploads come first and are not counted. Longer waits are split into server calls of up to 55 seconds. When the answer is not ready in time, the command still succeeds: it prints the thread id, the message id, `status: pending`, and a `bee threads wait <thread-id>` hint. A `stalled` status means the agent has not reported progress for a while: wait again, or abort and send again. The answer text comes first in markdown output; `--json` prints the full payload (`status`, `thread_id`, `message_id`, `client_message_id`, `hint`, `text`, `messages`, `files`).

  Each send carries a `client_message_id`, generated unless you pass `--client-message-id`. It is printed with every result and in any error after which the message may have been stored. Retries reuse it, so a message is never sent twice. Re-running the same command with `--client-message-id <id>` resumes that message instead of sending a new one. That also covers a send Bee did not confirm in time, shown with `message_id: (not confirmed)`. Re-running `create` with the same id returns the same thread. Photos and files are uploaded before the message is sent; if any upload fails, nothing is sent. Attaching them requires the Bee agent consent in the Bee app.

- `mcp` - Run or connect the MCP server (see [Use Bee with AI assistants](#use-bee-with-ai-assistants-mcp)). Subcommands: `serve`, `serve-http [--port N] [--token VALUE]`, `connect|disconnect <claude|claude-code|codex>`, `status`.

- `sync` - Export your Bee data to markdown files for AI agents. Re-runs are incremental by default (only changed daily summaries, conversations, and insights are re-fetched). Options: `--output <dir>`, `--recent-days N`, `--only <facts|todos|daily|conversations|insights>`, `--full`, `--since <epochMs>`.

- `proxy` - Start a local Bee API proxy. Options: `--port N`, `--socket [path]`, `--idle-timeout SECONDS`.

- `ping` - Run a quick connectivity check. Use `--count N` to repeat.

- `version` - Print the CLI version. Use `--json` for JSON output.

## Proxy Authentication

Use proxy auth when another trusted local process handles Bee API authentication and this CLI should send requests through it.

### Configure Proxy Mode

```bash
# HTTP proxy
bee login --proxy http://127.0.0.1:8787

# Unix socket proxy
bee login --proxy ~/.bee/proxy.sock
```

This saves proxy config to `~/.bee/proxy-{env}.json`. When proxy config exists, it takes precedence over stored token auth.

### Start Local Proxy Server

```bash
# TCP listener (default auto-picks from 8787)
bee proxy
bee proxy --port 8787
bee proxy --idle-timeout 300

# Unix socket listener (default: ~/.bee/proxy.sock)
bee proxy --socket
bee proxy --socket /tmp/bee-proxy.sock
```

Bee Proxy sets Bun's server idle timeout to 120 seconds by default. Use
`--idle-timeout SECONDS` to increase it for large exports, or `--idle-timeout 0`
to disable idle request timeouts. In socket mode, the CLI removes stale socket
files before listening.

## Enclave Attestation

The developer API runs inside an AWS Nitro enclave. Before the CLI sends any
request to it, it checks that the TLS connection it is about to use belongs to
a genuine enclave running a Bee-signed build. This mirrors the iOS and Android
apps (`AttestationVerifier.swift`, `AttestationVerifier.kt`). If any check
fails, the connection is closed before the request is written, so the
developer token is never sent. Production cannot opt out.

### What is verified

The evidence travels in the server's TLS leaf certificate, in X.509 extension
`2.23.133.5.4.9` (a NitroTPM CMW container). There is no separate attestation
endpoint and no client nonce. Freshness comes from the short-lived leaf, which
lives about 15 minutes, together with the signed timestamps described below.

For every TLS handshake to the developer API, the CLI checks:

1. **TLS chain**: the chain must lead to the pinned Bee CA for the environment
   (`sources/certs.ts`), and the hostname must match. This is the existing CA
   pin.
2. **COSE_Sign1**: the NitroTPM attestation document must be signed with ES384
   by the enclave certificate it contains.
3. **Nitro chain**: the enclave certificate must chain, through the document's
   `cabundle`, to the AWS Nitro Enclaves root in
   `sources/attestation/nitro-enclaves-root.der`. That file is pinned by its
   SHA-256 hash, `641a0321…bb5b`. The chain is checked at the enclave
   certificate's issuance time.
4. **Key binding**: SHA-256 of the TLS leaf's SubjectPublicKeyInfo must equal
   the metadata `pubkey-hash`, and its hex form must equal the signed
   `user_data`. Evidence copied onto a different TLS key fails.
5. **Freshness**: the attestation timestamp must fall within both the enclave
   certificate's validity and the TLS leaf's validity (5 minutes of clock skew
   allowed), and must not be in the future. The leaf itself must be valid now.
6. **Sigstore bundle**: the bundle must be version 1 and not expired. Its
   signed `context` must have `owner=bee`, the environment's `env`
   (`production` or `staging`), and `allowKeys=true`. In production, the
   context must also have `serviceName=app-api-developer`.
7. **Timestamp and signer**: an RFC 3161 timestamp from the pinned Sigstore
   TSA must cover the AMI Rekor entry. The AMI signing certificate must chain
   to the pinned `PceAmiBuilderRootCa` at that timestamp.
8. **Transparency log**: every AMI entry and signing-certificate entry must be
   included, via Merkle proof, under a checkpoint signed by a pinned Rekor log.
   The AMI entry's digest must equal SHA-256 of the canonical
   `{context, expires, pcrs, version}` payload. That payload must be signed by
   a logged, root-chained signing key.
9. **PCRs**: every PCR in the signed Sigstore `pcrMap` (PCR4, PCR7, PCR12 and
   PCR14 at minimum) must equal the PCR the NitroTPM measured.

### When it runs

- The check runs in Bun's `tls.checkServerIdentity` hook, on the certificate of
  the connection that carries the request. Once a leaf passes, the result is
  cached by the leaf's fingerprint until the leaf or the Sigstore bundle
  expires. A new leaf is verified again.
- Before the first request of each process, the client sends an
  unauthenticated `HEAD /`. It refuses to continue unless the hook actually ran
  and passed for that host, so a runtime that ignored the hook could never
  receive the token.
- Requests that carry credentials never follow redirects. Requests to a
  different origin are refused.
- Proxy mode (`bee login --proxy`) does not attach a token. The proxy holds the
  token and does its own attestation: `bee proxy` uses the attested client for
  its upstream requests. Proxy clients refuse requests that carry an
  `Authorization` header.
- The pairing call to `auth.beeai-services.com` uses system TLS and is not
  attested. The auth host is not an enclave, and the mobile apps exclude it
  too.
- On staging only, `BEE_STAGING_ATTESTATION_BYPASS=1` reports failures on
  stderr but lets requests through. This is the same as the mobile apps'
  non-production development bypass. It is ignored in production.

### Updating expected measurements

No PCR values are hard-coded. Expected measurements come from the Sigstore
bundle, which the AMI builder signs, logs in Rekor, and timestamps. A new
enclave build therefore needs no CLI change. A CLI change is needed only in
these cases:

- **Trust-anchor rotation** (Nitro root, `PceAmiBuilderRootCa`, Sigstore TSA
  certificates, Rekor log keys): edit `sources/attestation/trust.ts`. For the
  Nitro root, also replace `nitro-enclaves-root.der` and update
  `NITRO_ROOT_SHA256`. Keep these values in sync with the iOS client and treat
  each change as a security review.
- **Policy change** (a new `env` or `serviceName`): edit the `attestation`
  entry in `sources/environment.ts`.
- **Fixtures**: `sources/attestation/fixtures/prod-leaf-*.der` are real leaves
  recorded from production. To inspect a live server and record a new leaf, run:

  ```bash
  bun scripts/attestation-check.ts prod --save sources/attestation/fixtures/prod-leaf-c.der
  bun scripts/attestation-check.ts staging --url https://developer.ce.dev.bee-staging.com/
  ```

## Stream Events

Use `bee stream` to receive server-sent events (SSE). You can filter events with
`--types` (comma-separated) or pass `--types all` to receive everything. Each
event includes an `event` name and a JSON `data` payload.

Use `--agent` for a single-line, agent-friendly output like:
`Event new-utterance: [speaker_1] "Hello there" conv=uuid-string`.
Webhook templates use the same agent-friendly message for `{{message}}`.

Below are the event types and the payload fields the CLI expects/prints.

### connected

Sent when the stream connects. The `data` payload is typically empty or ignored.

### new-utterance

New transcript snippet.

Payload:
```json
{
  "utterance": {
    "text": "Hello there",
    "speaker": "speaker_1"
  },
  "conversation_uuid": "uuid-string"
}
```

### new-conversation

Conversation created.

Payload:
```json
{
  "conversation": {
    "id": 123,
    "uuid": "uuid-string",
    "state": "processing",
    "title": "Optional title"
  }
}
```

### update-conversation

Conversation updated.

Payload:
```json
{
  "conversation": {
    "id": 123,
    "state": "processed",
    "title": "Optional title",
    "short_summary": "Optional short summary"
  }
}
```

### update-conversation-summary

Short summary updated.

Payload:
```json
{
  "conversation_id": 123,
  "short_summary": "Summary text"
}
```

### delete-conversation

Conversation deleted.

Payload:
```json
{
  "conversation": {
    "id": 123,
    "title": "Optional title"
  }
}
```

### update-location

Conversation location updated.

Payload:
```json
{
  "conversation_id": 123,
  "location": {
    "latitude": 37.77,
    "longitude": -122.41,
    "name": "Optional name"
  }
}
```

### todo-created

Todo created.

Payload:
```json
{
  "todo": {
    "id": 10,
    "text": "Call dentist",
    "completed": false,
    "alarmAt": 1700000000000
  }
}
```

### todo-updated

Todo updated (same payload as todo-created).

### todo-deleted

Todo deleted.

Payload:
```json
{
  "todo": {
    "id": 10,
    "text": "Optional text"
  }
}
```

### journal-created

Journal created.

Payload:
```json
{
  "journal": {
    "id": 55,
    "state": "processed",
    "text": "Optional raw text",
    "aiResponse": {
      "message": "Optional assistant message",
      "cleanedUpText": "Optional cleaned text",
      "followUp": "Optional follow up",
      "todos": ["Optional todo"]
    }
  }
}
```

### journal-updated

Journal updated (same payload as journal-created).

### journal-deleted

Journal deleted.

Payload:
```json
{
  "journalId": 55,
  "reason": "Optional reason"
}
```

### journal-text

Raw journal text streamed in (e.g. as a voice note is transcribed).

Payload:
```json
{
  "journalId": 55,
  "text": "Optional raw text"
}
```

## Sync Command

The `sync` command exports all your Bee data to a local directory as markdown files.

### Usage

```bash
bee sync [--output <dir>] [--recent-days N] [--only <facts|todos|daily|conversations|insights>] [--full] [--since <epochMs>]
```

After a first sync, re-running `bee sync` on the same output directory is
**incremental**: it re-fetches only the daily summaries, conversations, and
insights that have changed since the last run (facts and todos are always re-fetched in full,
since they are small). Sync state is tracked in a `.bee-sync.json` manifest
inside the output directory; delete it (or the directory) to force a full
re-sync.

### Options

| Option | Default | Description |
|--------|---------|-------------|
| `--output <dir>` | `bee-sync` | Output directory for synced files |
| `--recent-days N` | all | Limit daily summaries, conversations, and insights to the last N days (facts and todos are always synced in full). Applies to full syncs only; ignored on an incremental run |
| `--only <targets>` | all | Limit sync to a comma-separated list: `facts`, `todos`, `daily`, `conversations`, `insights` (or `all`) |
| `--full` | off | Force a complete re-sync, ignoring the saved manifest, and rewrite it with fresh cursors |
| `--since <epochMs>` | — | Advanced/recovery: override the saved incremental cursor with an explicit epoch-milliseconds timestamp for changefeed-driven targets |

### Output Structure

```
bee-sync/
├── facts.md              # All facts (confirmed and pending)
├── todos.md              # All todos (open and completed)
├── daily/
│   └── YYYY-MM-DD/       # One folder per day
│       └── summary.md    # Daily summary
├── conversations/
│   └── YYYY-MM-DD/       # One folder per day
│       ├── 123.md        # Individual conversation files
│       ├── 456.md
│       └── ...
└── insights/
    └── YYYY-MM-DD/       # One folder per day the insight was generated
        └── 789.md        # Individual insight files
```

### Managed exports and reconciliation (opt-in)

An exported conversation or insight can remain on disk when a later Bee scan no
longer returns it. That is useful for a retained archive, but a tool that searches
those files can keep finding the old content. Managed mode lets you review which
unchanged exports should leave the active tree, with an offline restore path.

**Try it without a Bee account.** From a source checkout with Bun installed:

```bash
bun install --frozen-lockfile
bun run build
bun scripts/demo-managed-search.ts
```

The synthetic example runs the compiled CLI against localhost with disposable
configuration. Expect one search result after export, refresh and preview; zero
after apply; and one again after offline restore. Local edits and an unrelated
note survive. It cleans up its temporary files. See the
[example walkthrough](docs/managed-search-example.md) for the search scope and
the [maintainer review route](docs/managed-sync-review.md) for focused checks.

**Use managed mode with your account.** Start a separate output directory:

```bash
# Export or refresh; retain paths absent from the new scan.
bee sync --managed --output ./bee-managed-export
# Review the candidate paths and preserved conflicts in the printed plan.
bee sync --reconcile --output ./bee-managed-export
# Use the exact plan ID only after reviewing it.
bee sync --apply PLAN_ID --output ./bee-managed-export
# Recover quarantined files locally, without a Bee request.
bee sync --restore PLAN_ID --output ./bee-managed-export
```

Managed mode covers all five Bee CLI 0.9.0 export targets: facts, todos, daily
summaries, conversations and insights. It tracks files it writes and preserves
unknown or locally edited files. Export, preview and apply each require a full,
unfiltered scan. Absence does not prove server deletion. Apply revalidates the
exact plan before moving unchanged candidates into private quarantine; restore
never overwrites an occupied path. Quarantine remains a copy of the content, and
existing search indexes or caches need their own handling.

Ordinary sync retains its rendering and incremental behavior and refuses managed
directories. Both modes serialize cooperating writers and require a real output
directory; a symlink used as the output directory is rejected. The
[managed sync guide](docs/managed-sync.md) covers migration, conflicts, aggregate
files, interruption recovery and scan bounds.

Managed actions are currently unavailable on Windows because they require
durable directory synchronization. Ordinary sync remains available there.

### File Formats

#### facts.md

Contains all your facts organized by confirmation status.

```markdown
# Facts

## Confirmed

- Fact text here [tag1, tag2] (2024-01-15T10:30:00.000Z, id 42)
- Another fact (2024-01-14T08:00:00.000Z, id 41)

## Pending

- Unconfirmed fact (2024-01-16T12:00:00.000Z, id 43)
```

Each fact entry includes:
- The fact text
- Tags (if any) in brackets
- Creation timestamp in ISO 8601 format
- Unique fact ID

#### todos.md

Contains all your todos organized by completion status.

```markdown
# Todos

## Open

- Buy groceries (id 10, created 2024-01-15T09:00:00.000Z, alarm 2024-01-16T18:00:00.000Z)
- Call dentist (id 11, created 2024-01-15T10:00:00.000Z)

## Completed

- Finish report (id 9, created 2024-01-14T08:00:00.000Z)
```

Each todo entry includes:
- The todo text
- Unique todo ID
- Creation timestamp
- Alarm time (if set)

#### daily/YYYY-MM-DD/summary.md

Daily summary containing an overview of the day.

```markdown
# Daily Summary — 2024-01-15

- id: 100
- date_time: 2024-01-15T00:00:00.000Z
- created_at: 2024-01-16T02:00:00.000Z
- conversations_count: 5

## Short Summary

Brief overview of the day's activities.

## Summary

Detailed summary of conversations and events.

## Email Summary

Summary of email activity (if available).

## Calendar Summary

Summary of calendar events (if available).

## Locations

- 123 Main St, City (37.77490, -122.41940)
- Coffee Shop (37.78500, -122.40900)

## Conversations

- 123 (2024-01-15T09:00:00.000Z - 2024-01-15T09:30:00.000Z) — Meeting with team
- 124 (2024-01-15T14:00:00.000Z - 2024-01-15T14:15:00.000Z) — Quick chat
```

#### conversations/YYYY-MM-DD/ID.md

Individual conversation transcripts with full details.

```markdown
# Conversation 123

- start_time: 2024-01-15T09:00:00.000Z
- end_time: 2024-01-15T09:30:00.000Z
- device_type: ios
- state: processed
- created_at: 2024-01-15T09:00:00.000Z
- updated_at: 2024-01-15T10:00:00.000Z

## Short Summary

Brief description of the conversation.

## Summary

Detailed summary of what was discussed.

## Primary Location

- 123 Main St, City (37.77490, -122.41940)
- created_at: 2024-01-15T09:00:00.000Z

## Suggested Links

- https://example.com/resource (2024-01-15T09:15:00.000Z)

## Transcriptions

### Transcription 456
- realtime: false

- Speaker 1: Hello, how are you?
- Speaker 2: I'm doing well, thanks!
```

Each conversation file includes:
- Metadata (timestamps, device type, state)
- Short and detailed summaries
- Primary location with coordinates
- Suggested links extracted from the conversation
- Full transcription with speaker labels

#### insights/YYYY-MM-DD/ID.md

Individual insights Bee generated about you.

```markdown
# Insight 789 — Morning focus blocks

- id: 789
- generated_at: 2024-01-15T16:00:00.000Z

## Description

You do your deepest work before 11am on days without early meetings.

## Suggested Actions

- Block 9-11am for focused work on Tuesdays and Thursdays.
```

Insights you dismissed or marked inaccurate in the app are not synced. A
`## Corrections` section is added when an insight has corrections.

### Examples

Sync to the default directory:

```bash
bee sync
```

Sync to a custom directory:

```bash
bee sync --output ~/Documents/bee-backup
```

Sync only specific data:

```bash
bee sync --only facts,todos
```

Limit daily summaries and conversations to the last 7 days:

```bash
bee sync --recent-days 7
```

### Notes

- The first sync (or `--full`) fetches everything; facts and todos are always re-fetched in full
- Re-runs are incremental: only daily summaries, conversations, and insights that changed since the last run are re-fetched, tracked via the `.bee-sync.json` manifest in the output directory
- Conversations and daily summaries are fetched concurrently for faster syncing
- All timestamps are in ISO 8601 format (UTC)
- The output directory is created if it doesn't exist
- In ordinary sync, existing files for changed items are overwritten in place; deletes are not reconciled, so a local file for an item later deleted on the server remains until a `--full` re-sync into a fresh directory. Opt-in managed mode provides a separate review and recoverable-quarantine workflow as described above.

## License

MIT

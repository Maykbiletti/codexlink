# CodexLink Telegram Plugin

This is the bundled Telegram plugin for **CodexLink** — connecting one visible local Codex CLI session to Telegram with a serial local queue and strict chat allowlisting.

It is intentionally **not** an autonomous answer bot.

> Looking for the main quick start and native `/telegram` menu setup? See the root [README.md](../README.md) ([Deutsch](../README.de.md)).

---

## What It Does

- Polls Telegram updates into a local serial queue (`inbox.jsonl` / `state.json`).
- Keeps inbound and outbound history cleanly under a local profile state directory.
- Separates private direct chats and group threads strictly.
- Binds the live visible `app-server` thread ID without opening a second shadow session.
- Defers automatic delivery until the foreground session is idle (with escalation override when urgent).
- Supports **native `/telegram` menu profiles** (`telegram-menu.json`, DPAPI-encrypted bot token) as well as classic `.env` profiles.
- Supports strict mention-only group routing (`BLUN_TELEGRAM_GROUP_DELIVERY=mentions`), quiet team awareness (`observe`), or broad intake (`all`).
- Supports an optional shared Team Relay (local JSONL file or HTTP server) for multi-agent group coordination.

## What It Does Not Do

- No hidden second shadow session.
- No autonomous answer loop inventing replies behind the operator's back.
- No unverified process termination (all sidecar restarts are ownership-gated via `.meta.json`).

---

## Configuration Modes: Native Menu vs. Classic `.env`

### 1. Native `/telegram` Menu Mode (`telegram-menu.json`)

When a profile is managed through the native `/telegram` picker (`bin/codexlink-telegram.ps1`, `CODEXLINK_MENU=1`):

- Settings are stored in `<stateDir>/telegram-menu.json` (`version: 1`, `profile`, `chats`, `protectedToken`).
- `protectedToken` is encrypted per Windows user via DPAPI (`ConvertFrom-SecureString`); the plaintext token is decrypted only in process memory at bridge start and verified against `CODEXLINK_TELEGRAM_REVISION` (SHA-256 of `protectedToken`).
- If `telegram-menu.json` is malformed, uses a reparse point/symlink, has an empty `chats` array, or fails revision/profile verification, `loadConfig()` fails closed (`botToken = ""`, `chats = []`).
- Menu-managed profiles automatically lock down these overrides in `lib/env.js`:
  - `BLUN_TELEGRAM_PLUGIN_MODE=plugin`
  - `BLUN_TELEGRAM_GROUP_DELIVERY=mentions`
  - `BLUN_TELEGRAM_TEAM_RELAY_MODE=off`
  - `BLUN_MNEMO_SYNC_ENABLED=0`
  - `BLUN_MNEMO_TELEGRAM_CAPTURE_ENABLED=0`
- Existing `.env` legacy token profiles are never migrated silently; keep legacy profiles and menu profiles separate.

### 2. Classic `.env` Mode

Default state directory:

`%USERPROFILE%\.codex\channels\telegram-<profile>` (legacy fallback: `%USERPROFILE%\.codex\channels\codexlink-telegram`)

Files created in the state directory:

- `telegram-menu.json` *(native menu profiles)* or `.env` *(classic profiles)*
- `state.json`, `inbox.jsonl`, `outbox.jsonl`, `activity.log`
- `prompts/`, `responses/`
- `poller.pid`, `dispatcher.pid`, `responder.pid`, `team-relay.pid` *(each paired with `.meta.json` ownership metadata)*

---

## Environment Variables (Classic Profiles)

Copy `.env.example` to `.env` in the state directory or export environment variables:

- `BLUN_TELEGRAM_AGENT_NAME`
- `BLUN_TELEGRAM_BOT_TOKEN`
- `BLUN_TELEGRAM_ALLOWED_CHAT_ID` (`chatId` or comma-separated list like `123456789,-1001234567890`)
- `BLUN_TELEGRAM_CODEX_BIN`
- `BLUN_TELEGRAM_THREAD_ID`
- `BLUN_TELEGRAM_RESUME_TIMEOUT_MS` (default `15000`)
- `BLUN_TELEGRAM_IDLE_COOLDOWN_MS` (default `3000`)
- `BLUN_TELEGRAM_PENDING_REPLY_TIMEOUT_MS` (default `1800000`)
- `BLUN_TELEGRAM_PROGRESS_RELAY` (`status` by default; `commentary` or `off`)
- `BLUN_TELEGRAM_DISPATCH_MODE` (`deferred` by default; `legacy` for eager dispatch)
- `BLUN_TELEGRAM_GROUP_DELIVERY` (`all` by default for classic bridges; `observe` for team-wide context without auto-replies; `mentions` for strict multi-agent routing)
- `BLUN_TELEGRAM_TEAM_RELAY_MODE` (`both` by default; `off`, `publish`, or `consume`)
- `BLUN_TELEGRAM_TEAM_RELAY_FILE` (defaults to `%ProgramData%\Blun\codexlink\blun-team-relay.jsonl` on Windows)
- `BLUN_TELEGRAM_TEAM_RELAY_URL` (shared HTTP relay endpoint for multiple machines)
- `BLUN_TELEGRAM_TEAM_RELAY_SECRET` (optional bearer secret for the shared HTTP relay)
- `BLUN_TELEGRAM_TEAM_RELAY_PRIVATE` (`0` by default; private DMs are never shared)
- `BLUN_TELEGRAM_TEAM_RELAY_START` (`tail` by default so enabling the relay never replays old history)

---

## Team Relay

Telegram's Bot API does not reliably deliver bot-to-bot group messages to other bots. For multi-agent teams using classic profiles, CodexLink supports a separate Team Relay:

- Every participating agent can publish inbound group messages it sees and its own outbound Telegram replies.
- With `BLUN_TELEGRAM_GROUP_DELIVERY=observe`, agents receive non-addressed team messages as quiet situational context without creating automatic replies.
- Private DMs stay private unless `BLUN_TELEGRAM_TEAM_RELAY_PRIVATE=1` is explicitly configured.
- Private-DM context cannot leak into a group by accident; manual bridge replies require both `allow_private_to_group=true` and `confirm_group_broadcast=true`.

Minimal local setup on one Windows machine:

```text
BLUN_TELEGRAM_TEAM_RELAY_MODE=both
BLUN_TELEGRAM_TEAM_RELAY_FILE=%ProgramData%\Blun\codexlink\blun-team-relay.jsonl
BLUN_TELEGRAM_TEAM_RELAY_PRIVATE=0
```

Minimal external publisher JSON format (normalized internally and deduplicated by `source_agent + chat_id + message_id`):

```json
{
  "source_agent": "example-source",
  "target_agent": "example-target",
  "chat_id": "-1001234567890",
  "message_id": "telegram-id",
  "scope": "engineering",
  "priority": "normal",
  "text": "..."
}
```

Multi-machine HTTP relay server:

```powershell
$env:BLUN_TELEGRAM_TEAM_RELAY_HOST = "0.0.0.0"
$env:BLUN_TELEGRAM_TEAM_RELAY_PORT = "28787"
$env:BLUN_TELEGRAM_TEAM_RELAY_SECRET = "change-me"
codexlink telegram-relay-server
```

```text
BLUN_TELEGRAM_TEAM_RELAY_MODE=both
BLUN_TELEGRAM_TEAM_RELAY_URL=http://SERVER-IP:28787/events
BLUN_TELEGRAM_TEAM_RELAY_SECRET=change-me
BLUN_TELEGRAM_TEAM_RELAY_PRIVATE=0
```

---

## Public Trigger Model

Public profiles work cleanly without private team names. Default neutral triggers include:

- Slash commands: `/ai`, `/ask`, `/debug`, `/fix`, `/review`, `/explain`, `/translate`, `/summarize`, `/analyze`
- Mentions / names: `@ai`, `@assistant`, `@bot`, `assistant`, `gpt`, `codex`, `claude`, `openai`
- Common multilingual natural-language phrases for help, debugging, fixes, reviews, translation, summarization, and analysis

Slash commands and `@` mentions are recommended because they stay explicit across every language.

---

## MCP Bridge Tools

- `bridge_status`
- `bridge_bind_current_thread`
- `bridge_poll_once`
- `bridge_list_queue`
- `bridge_inject_next`
- `bridge_reply`
- `bridge_relay_once`
- `bridge_team_relay_once`
- `bridge_tail_activity`

---

## Runtime Split & Process Ownership

- `poller.js` — fetches Telegram updates into the local queue.
- `dispatcher.js` — delivers queued work into the bound live thread once the current turn is quiet.
- `responder.js` — sends completed replies back to Telegram.
- `team-relay-consumer.js` — reads the shared relay and queues relevant group events.
- `team-relay-server.js` — serves shared relay events over HTTP across machines.

Sidecar restarts are strictly ownership-gated: CodexLink writes `.meta.json` beside each `.pid` file and stops a running sidecar **only** when PID, script path, agent name, and state directory match. Unverified processes are skipped and logged instead of killed.

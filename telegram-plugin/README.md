# CodexLink Telegram Plugin

This is the bundled Telegram plugin for CodexLink.

It is intentionally **not** an autonomous answer bot.

## What it does

- polls Telegram updates into a local queue
- stores inbound and outbound history under a local state directory
- keeps private chats and group threads separated
- binds a live thread id
- injects private messages and, by default, group messages into the active app-server thread
- steers active turns when the app-server supports it
- keeps queued Telegram messages visible when they are waiting instead of ready to deliver
- sends explicit manual replies from the visible operator session
- supports strict mention-only group routing when `BLUN_TELEGRAM_GROUP_DELIVERY=mentions`
- lets escalation-style messages bypass the normal idle queue
- can publish and consume a shared team relay so bot-to-bot group messages do not depend on Telegram raw delivery

## What it does not do

- no hidden second session
- no autonomous answer loop
- no background reply worker pretending to be the operator

## State

Default state directory:

`%USERPROFILE%\\.codex\\channels\\codexlink-telegram`

Files created there:

- `.env`
- `state.json`
- `inbox.jsonl`
- `outbox.jsonl`
- `activity.log`
- `prompts/`
- `responses/`
- `poller.pid`
- `dispatcher.pid`
- `responder.pid`
- `team-relay.pid`

## Env

Copy `.env.example` to `.env` in the state directory or export env vars:

- `BLUN_TELEGRAM_AGENT_NAME`
- `BLUN_TELEGRAM_BOT_TOKEN`
- `BLUN_TELEGRAM_ALLOWED_CHAT_ID` (`chatId` or comma-separated list like `123456789,-1001234567890`)
- `BLUN_TELEGRAM_CODEX_BIN`
- `BLUN_TELEGRAM_THREAD_ID`
- `BLUN_TELEGRAM_RESUME_TIMEOUT_MS`
- `BLUN_TELEGRAM_IDLE_COOLDOWN_MS`
- `BLUN_TELEGRAM_PENDING_REPLY_TIMEOUT_MS`
- `BLUN_TELEGRAM_PROGRESS_RELAY` (`status` by default, `commentary` to mirror commentary updates, `off` to disable progress notices)
- `BLUN_TELEGRAM_DISPATCH_MODE` (`deferred` by default, `legacy` to restore eager dispatch)
- `BLUN_TELEGRAM_GROUP_DELIVERY` (`all` by default for public/single-agent bridges, `observe` for team-wide context delivery without automatic replies, `mentions` for strict multi-agent routing)
- `BLUN_TELEGRAM_TEAM_RELAY_MODE` (`both` by default, or `off`, `publish`, `consume`)
- `BLUN_TELEGRAM_TEAM_RELAY_FILE` (defaults to `%ProgramData%\Blun\codexlink\blun-team-relay.jsonl` on Windows; use a shared absolute path for agents under different machines/accounts)
- `BLUN_TELEGRAM_TEAM_RELAY_URL` (shared HTTP relay endpoint for multiple machines)
- `BLUN_TELEGRAM_TEAM_RELAY_SECRET` (optional bearer secret for the shared HTTP relay)
- `BLUN_TELEGRAM_TEAM_RELAY_PRIVATE` (`0` by default; private DMs are not shared)
- `BLUN_TELEGRAM_TEAM_RELAY_START` (`tail` by default so enabling the relay does not replay old group history)

## Team relay

Telegram does not reliably deliver bot-to-bot group messages to every bot. CodexLink therefore supports a separate team relay:

- every participating agent can publish inbound group messages it sees
- every participating agent can publish its own outbound Telegram messages
- every participating agent can consume the shared relay and, with `BLUN_TELEGRAM_GROUP_DELIVERY=observe`, receive all group messages as context while only replying to direct/scope-relevant work
- private DMs stay private unless `BLUN_TELEGRAM_TEAM_RELAY_PRIVATE=1` is explicitly set
- private-DM context cannot be sent into a group by accident; manual bridge replies need both `allow_private_to_group=true` and `confirm_group_broadcast=true`

Minimal local setup for multiple agents on one Windows machine is now the default. All agents use the shared ProgramData relay path unless `BLUN_TELEGRAM_TEAM_RELAY_FILE` or `BLUN_TELEGRAM_TEAM_RELAY_URL` is configured:

```text
BLUN_TELEGRAM_TEAM_RELAY_MODE=both
BLUN_TELEGRAM_TEAM_RELAY_FILE=%ProgramData%\Blun\codexlink\blun-team-relay.jsonl
BLUN_TELEGRAM_TEAM_RELAY_PRIVATE=0
```

External publishers can also write the minimal snake_case event format. CodexLink normalizes it to the internal camelCase format and deduplicates by `source_agent + chat_id + message_id`:

```json
{
  "source_agent": "dieter",
  "target_agent": "alfred",
  "chat_id": "-1003927574737",
  "message_id": "telegram-id",
  "scope": "engineering",
  "priority": "normal",
  "text": "..."
}
```

The HTTP relay also accepts the same event wrapped as `{ "event": ... }`, `{ "payload": ... }`, `{ "data": ... }`, or `{ "message": ... }`. Invalid POSTs return the concrete missing required fields.

For multiple machines, run one shared relay server and point every agent at the same URL:

```powershell
$env:BLUN_TELEGRAM_TEAM_RELAY_HOST="0.0.0.0"
$env:BLUN_TELEGRAM_TEAM_RELAY_PORT="28787"
$env:BLUN_TELEGRAM_TEAM_RELAY_SECRET="change-me"
blun-codex telegram-relay-server
```

```text
BLUN_TELEGRAM_TEAM_RELAY_MODE=both
BLUN_TELEGRAM_TEAM_RELAY_URL=http://SERVER-IP:28787/events
BLUN_TELEGRAM_TEAM_RELAY_SECRET=change-me
BLUN_TELEGRAM_TEAM_RELAY_PRIVATE=0
```

Agent outbound messages should still publish to the relay, because Telegram may not expose those bot messages as raw updates to other bots.

Recommended team mode:

```text
BLUN_TELEGRAM_GROUP_DELIVERY=observe
```

In this mode direct messages and explicit agent mentions still behave as actionable work. Other group messages are injected as `observe` context so the agent can keep situational awareness, but CodexLink does not track an automatic Telegram reply for them.

## Public trigger model

CodexLink keeps personal agent names, but public repos should also work without private names such as "Otto" or "Alfred".

Default neutral triggers include:

- slash commands: `/ai`, `/ask`, `/debug`, `/fix`, `/review`, `/explain`, `/translate`, `/summarize`, `/analyze`
- mentions or names: `@ai`, `@assistant`, `@bot`, `assistant`, `gpt`, `codex`, `claude`, `openai`
- common natural phrases in multiple languages for help, explanation, debugging, fixes, review, translation, summarization, analysis, improvement, and optimization

Slash commands and `@` mentions are the recommended universal path because they remain clear in every language. Natural-language triggers are best-effort multilingual shortcuts, not the sole routing contract.

## Tools

- `bridge_status`
- `bridge_bind_current_thread`
- `bridge_poll_once`
- `bridge_list_queue`
- `bridge_inject_next`
- `bridge_reply`
- `bridge_send_file` — send local files or photos (`document`, `photo`, `auto`) with fail-closed secret/state/root allowlist validation, symlink/size guards, confirmed receipts (`messageId`, `fileId`, `fileName`, `sha256` — no full host path), and fail-closed `TELEGRAM_UNCERTAIN_TIMEOUT` protection
- `bridge_edit_message` — edit an existing bot message in place without chat spam (allowlist + server-side origin binding + private-DM leak guard)
- `bridge_send_owner_dm` — send a proactive plain-text owner DM (strict DSGVO Art. 7 opt-in via verified owner DM command or interactive local CLI challenge, instantly revocable with `owner-dm off`, requires private allowlisted `BLUN_TELEGRAM_OWNER_CHAT_ID`)
- `bridge_telegram_menu` — powers the `/telegram` slash menu (`status`, `allowlist`, `recent_receipts`, `owner_dm_off`; agent MCP cannot self-enable owner DMs)
- `bridge_relay_once`
- `bridge_team_relay_once`
- `bridge_tail_activity`

## `/telegram` Menu & Clean TUI Hook

- Terminal CLI: `blun-codex telegram [menu|status|send-file|edit|receipts|queue|owner-dm|help]`
- Codex plugin skill: `skills/telegram/SKILL.md` (`/telegram` inside Codex)
- Clean TUI Hook (opt-in via `BLUN_TELEGRAM_CLEAN_TUI_HOOK=1`): renders clean `[Telegram · Sender] message` lines (or `[Telegram] message` with `BLUN_TELEGRAM_CLEAN_TUI_TAG_ONLY=1`) in the console while delivering routing metadata, Mnemo context, and attachment paths via a single-use SHA-256 `UserPromptSubmit` hook (`hooks/telegram-context-hook.mjs`) with strict cross-thread isolation (DSGVO Art. 5).

## Runtime split

- `poller.js` only fetches Telegram updates into the queue
- `dispatcher.js` only retries queue delivery into the bound live thread after the current run is quiet
- `responder.js` only relays finished answers back out
- `team-relay-consumer.js` only reads the shared relay and queues relevant group messages
- `team-relay-server.js` stores and serves shared relay events for machines that cannot share one local file
- none of them are allowed to invent an answer on their own

Sidecar restarts are ownership-gated. CodexLink writes a small `.meta.json`
next to each pid file and only stops a running sidecar when the pid, script,
agent name and state directory match that metadata. If ownership cannot be
verified, the restart is skipped and logged instead of killing a possibly
unrelated Node/Claude/agent process.

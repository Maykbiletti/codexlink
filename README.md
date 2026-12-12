<div align="center">

# CodexLink

**Your agent in your pocket.**

[![MIT License](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![Powered by BLUN](https://img.shields.io/badge/Powered%20by-BLUN-22D3EE.svg)](https://blun.ai)

</div>

CodexLink is the BLUN launcher for one visible local CLI session with optional
Telegram delivery.

It keeps transport, queueing, runtime state, and Telegram sidecars wrapped
around the operator without starting a hidden second session.

Telegram delivery is serial by default:

- inbound messages land in a local queue first
- active work is not interrupted immediately
- direct messages wait until the visible session is quiet
- ambient group noise stays queued until it is relevant or manually drained
- escalation-style messages can still jump the line
- stale pending replies time out automatically, so the queue cannot block forever

## Native Telegram menu (Windows source build)

The optional Windows frontend adds a local `/telegram` command to the Codex
command picker. It is not a prompt, a global keyboard shortcut or a plugin
for an already running stock Codex binary. Build it once from a clean checkout
with Git, Node, an npm Codex installation, MSVC Build Tools, the Windows SDK
and the prerequisites of the pinned upstream Codex release:

```powershell
git clone --depth 1 --branch rust-v0.172.0 https://github.com/openai/codex.git ..\codex-0172
rustup toolchain install 1.99.1 --profile minimal
npm ci --ignore-scripts
node --test tests/telegram-menu.test.mjs tests/telegram-delivery.test.mjs
.\build-telegram-tui.ps1 -Source ..\codex-0172 -CheckOnly
.\build-telegram-tui.ps1 -Source ..\codex-0172
node bin/blun-codex.js
```

For an installed copy of this version, run `codexlink build-telegram ..\codex-0172 --check-only`
and then `codexlink build-telegram ..\codex-0172` instead of calling the build
script directly. The package ships the source patches, not a local executable.
The installed directory must be writable. Rebuild after reinstalling CodexLink.

Use a short Cargo cache path on Windows (a drive root works for the deep
V8 submodule paths). The script creates an isolated Git
worktree, runs the menu test and builds the CLI before replacing only
`bin/codexlink-tui.exe`. The installed Codex binary is not replaced.
Keep the companion script beside the frontend. Open the new frontend once;
subsequent menu actions do not require restarting Codex. The source patch is
for the pinned Codex commit only. Retain the upstream license and notices
when distributing derived binaries.

- Type `/telegram`, use the arrow keys and Enter, or dismiss with Escape.
  Never paste a bot token into chat. Enter it only at the masked local prompt.
- The native picker reads `ui_locale` from `$BLUN_HOME/tui.toml` (default
  `~/.blun/tui.toml`) once per launch. With no preference or `auto`, it uses
  `CODEXLINK_LANGUAGE` then the Windows display language. German and English
  are available, with English as fallback. The setup script has its own prompts.
- Use a new profile for a new bot. Set the token, allow a positive direct
  chat ID or a negative group ID, then select **Restart Telegram bridge**.
  Entering an existing direct ID asks for removal. An empty list denies all.
- Reconnect checks the bot with Telegram and starts missing components.
  Restart also replaces verified bridge processes. The launcher checks
  configured profiles on start and `resume` (including `resume --last`).
  Use `--telegram off` to skip this integration on launch.
- Menu settings live in the profile's `telegram-menu.json`: allowed chat IDs
  and a Windows user-protected token. The bridge receives the token at
  runtime and contacts Telegram; it is not passed as a slash argument.
  Removing a chat does not delete existing transcripts. Menu profiles
  disable team relay and Mnemo sync. Existing legacy token files are not
  migrated automatically. Keep those profiles separate.

### Telegram replies

The bridge routes an automatic reply by its Codex turn ID, not by the time
of the next answer in the transcript. With the patched frontend, pressing
Enter during an identified Telegram turn queues the local draft for a
separate turn. The turn marker contains a random ID, not a chat ID or text.
For menu profiles the bridge checks the original input ID against the local
app server before relaying. If a local input and a Telegram message land in
the same turn, the answer stays local. A temporary lookup failure delays
delivery instead of guessing the destination.

On Windows, the native menu waits for the launcher to bind the active
profile and thread. It checks that the editor is idle even if no input
is visible yet. If the console changes before submission, the message
stays queued. A pending reply can resume in the original thread, not in
a different thread opened during the restart.

The sender checks the destination again before sending. A connection failure
before the write can be retried. A missing or mismatched acknowledgement
after a write is marked unconfirmed rather than automatically resent. Check
the destination chat before manually repeating a message. The Telegram
doctor reports counts of unconfirmed and failed replies in retained history.
Removing a chat still blocks delivery; changing profiles does not transfer
pending messages.

## Install

From GitHub:

```powershell
npm install -g github:maykbiletti/codexlink
```

From npm:

```powershell
npm install -g @blunking/codexlink
```

Local development:

```powershell
cd codexlink
npm install
npm link
```

## Quick Start

Start normally:

```powershell
blun-codex
```

Enable Telegram:

```powershell
blun-codex telegram-plugin
```

If Telegram is not configured yet, CodexLink starts a short setup flow and asks
for the Telegram bot token.

Then open Telegram and send one message to the bot. CodexLink detects the chat
or group automatically and writes the local configuration to the right place.
You do not need to look up a chat ID or edit a `.env` file by hand.

Check the setup:

```powershell
blun-codex telegram-doctor
```

## Commands

Normal startup:

```powershell
blun-codex
```

Alias:

```powershell
codexlink
```

Telegram mode:

```powershell
blun-codex telegram-plugin
```

Manual setup:

```powershell
blun-codex telegram-setup
```

Legacy equivalent:

```powershell
blun-codex --telegram plugin
```

Status:

```powershell
blun-codex telegram-status
```

Doctor:

```powershell
blun-codex telegram-doctor
```

JSON doctor output:

```powershell
blun-codex telegram-doctor --json
```

Repair stale runtime state and then restart Telegram mode:

```powershell
blun-codex telegram-doctor --fix
blun-codex telegram-plugin
```

Dry run:

```powershell
blun-codex telegram-plugin --print-only
```

## Queue Behavior

When Telegram messages arrive while work is running, the visible CLI input stays
untouched. Pending messages stay visible in the window title and status output
until the reply is sent or the message really expires.

You can inspect the queue at any time:

```powershell
blun-codex telegram-status
```

Progress notices are intentionally conservative. By default, Telegram receives
final replies plus a neutral status notice for longer real work. Internal
commentary is not mirrored as a second answer.

Set one of these values when you need different behavior:

```text
BLUN_TELEGRAM_PROGRESS_RELAY=commentary
BLUN_TELEGRAM_PROGRESS_RELAY=off
```

## Visible Console Injection

By default, CodexLink injects messages through the app server into the active
thread. Enable Windows keyboard injection only when Telegram messages must land
visibly in the original CLI console:

```text
BLUN_TELEGRAM_VISIBLE_CONSOLE_INJECT=force
```

In this mode, CodexLink writes the message into the visible input field, waits
briefly, and sends a real `Enter` / `VK_RETURN` key event. The reply is still
tracked from the visible session and sent back to Telegram.

Short reachability pings, such as the product name, `Assistant`, or a custom
profile name, are treated as real thread input by default. This keeps Telegram
from behaving like a separate hidden bot.

To restore the older ack-only behavior for these pings:

```text
BLUN_TELEGRAM_PING_ACK_ONLY=1
```

## Group Delivery

Group messages are delivered to the active CLI by default. Telegram is only the
transport; the visible agent decides inside the thread whether a message is
relevant.

For broad group intake:

```text
BLUN_TELEGRAM_GROUP_DELIVERY=all
BLUN_TELEGRAM_VISIBLE_CONSOLE_INJECT=force
```

In `all` mode, the poller accepts every message from allowed chats, regardless
of whether the sender is human or bot. `message.from.is_bot` is stored as
metadata and is not filtered at receive time.

Useful settings for this mode:

```text
BLUN_TELEGRAM_ALLOWED_CHAT_ID=<private-user-id>,<group-id>
BLUN_TELEGRAM_GROUP_DELIVERY=all
BLUN_TELEGRAM_VISIBLE_CONSOLE_INJECT=force
BLUN_TELEGRAM_VISIBLE_CONSOLE_SUBMIT_DELAY_MS=260
BLUN_TELEGRAM_TEAM_RELAY_URL=
```

Image and file messages also flow through the visible console in `force` mode.
The generated prompt contains the local attachment path.

To send attachments through the app server instead of the visible console:

```text
BLUN_TELEGRAM_VISIBLE_CONSOLE_SKIP_ATTACHMENTS=1
```

Leave `BLUN_TELEGRAM_TEAM_RELAY_URL` empty when no shared HTTP relay is running.
A broken relay URL can add latency because publish/read attempts wait for an
unreachable endpoint.

For configured HTTP relays, the timeout can be shortened:

```text
BLUN_TELEGRAM_TEAM_RELAY_TIMEOUT_MS=1200
```

For real agent teams, the recommended mode is:

```text
BLUN_TELEGRAM_GROUP_DELIVERY=observe
```

In `observe` mode, every agent receives group messages as context in the active
CLI. Directly addressed messages remain `direct`; non-addressed group messages
are injected as `observe` and do not produce an automatic Telegram reply.

Observe rule: stay quiet by default. The agent should answer or act only when
the message explicitly asks the group for help, its own scope is affected, a
concrete error or risk is visible, or a short expert answer adds real value.

Use the older conservative mode when several agents must share the same group
chat very strictly:

```text
BLUN_TELEGRAM_GROUP_DELIVERY=mentions
```

In `mentions` mode, group messages are delivered directly only when they mention
the current agent, contain a universal assistant trigger, or match the lane.
Messages addressed to known other agents stay ambient:

```text
BLUN_TELEGRAM_MENTION_NAMES=assistant,codex
BLUN_TELEGRAM_OTHER_AGENT_NAMES=designer,reviewer,ops
```

Mention names are passed to the poller, dispatcher, responder, and team relay
consumer. This matters because sidecars classify group and relay messages before
they are injected into the visible CLI.

Important: a Telegram bot token must not be polled by old or foreign pollers at
the same time. If Telegram reports `Conflict: terminated by other getUpdates
request`, close all old `blun-codex telegram-plugin` windows for that bot and
start exactly one current session.

## Team Relay

Telegram does not reliably deliver bot messages in groups as raw updates to
other bots. For real agent-to-agent communication, CodexLink can use an optional
shared relay channel. Human group messages and agent outbound messages are
written as JSONL events or sent to a central relay endpoint, then consumed by
other profiles.

On one Windows machine, the normal installation uses a shared relay file:

```text
%ProgramData%\Blun\codexlink\blun-team-relay.jsonl
```

Recommended local relay settings:

```text
BLUN_TELEGRAM_TEAM_RELAY_MODE=both
BLUN_TELEGRAM_TEAM_RELAY_FILE=%ProgramData%\Blun\codexlink\blun-team-relay.jsonl
BLUN_TELEGRAM_TEAM_RELAY_PRIVATE=0
```

External publishers may use this minimal team-relay format. CodexLink
normalizes it internally and deduplicates by `source_agent + chat_id +
message_id`:

```json
{
  "source_agent": "agent-a",
  "target_agent": "agent-b",
  "chat_id": "-1000000000000",
  "message_id": "telegram-id",
  "scope": "engineering",
  "priority": "normal",
  "text": "..."
}
```

Across multiple machines, use a shared relay server:

```powershell
$env:BLUN_TELEGRAM_TEAM_RELAY_HOST="0.0.0.0"
$env:BLUN_TELEGRAM_TEAM_RELAY_PORT="28787"
$env:BLUN_TELEGRAM_TEAM_RELAY_SECRET="change-me"
blun-codex telegram-relay-server
```

Point every agent at the same endpoint:

```text
BLUN_TELEGRAM_TEAM_RELAY_MODE=both
BLUN_TELEGRAM_TEAM_RELAY_URL=http://SERVER-IP:28787/events
BLUN_TELEGRAM_TEAM_RELAY_SECRET=change-me
BLUN_TELEGRAM_TEAM_RELAY_PRIVATE=0
```

Private direct messages stay private. A private DM context may be broadcast into
a group only with an explicit group-broadcast approval. Manual bridge replies
need both flags:

```text
allow_private_to_group=true
confirm_group_broadcast=true
```

Directly addressed team-bot messages are handled like normal team work in group
mode. In `observe` mode, the agent can see non-addressed team messages too, but
does not automatically answer them.

## Dispatch Mode

The default dispatch mode is:

```text
BLUN_TELEGRAM_DISPATCH_MODE=deferred
```

Telegram messages are treated like normal CLI input. If the visible run is still
active, the message stays in the local queue and is injected after the current
run. Normal `direct` messages and continue signals do not bypass this lock; only
real escalation events may jump the line.

The doctor checks whether `observe` mode and team relay are wired correctly and
whether a configured HTTP relay endpoint is reachable.

When an agent does not see other bot messages, the decisive check is this: the
message must appear in `activity.log`, `inbox.jsonl`, or the shared relay. If it
is missing there, it is not a trigger or prompt issue; the sender is not
publishing into the same relay.

## Custom Profiles

Normal startup does not need a custom profile.

If you only need one runtime slot on your machine, this is enough:

```powershell
blun-codex telegram-plugin
```

Use a custom profile only for advanced setups or parallel operation, for example
when multiple operators run on the same machine.

Example:

```powershell
blun-codex --profile reviewer telegram-plugin
```

## Private Local Profiles

If you run more than one operator on the same machine, do not start all of them
on the shared `default` slot.

Use a dedicated private profile per operator:

```powershell
blun-codex --profile reviewer telegram-plugin
```

Why this matters:

- `blun-codex telegram-plugin` without `--profile` uses the shared `default`
  runtime slot
- starting a second operator on `default` replaces the first `default` runtime
- a private profile gives that operator a separate runtime slot, state
  directory, and Mnemo binding

For private local profiles:

- keep the profile local on the machine
- give it its own `agent_name`
- give it its own Telegram state directory
- do not ship internal agent profiles in the public package

Local private profiles are loaded from:

```text
%USERPROFILE%\.codex\profiles\codexlink\<name>.json
```

Example:

```powershell
blun-codex --profile reviewer telegram-plugin
```

looks for:

```text
%USERPROFILE%\.codex\profiles\codexlink\reviewer.json
```

## First-Run Setup

`blun-codex telegram-plugin` behaves like a guided setup for normal users:

1. check whether Telegram is already configured
2. ask only for a missing bot token
3. wait for one Telegram message to the bot when no chat is paired yet
4. detect and store the chat or group ID automatically
5. continue into Telegram mode

Allowed chat IDs are no longer typed by hand. To pair a different chat or group
later, run:

```powershell
blun-codex telegram-setup
```

If something is missing later, `blun-codex telegram-doctor` tells you exactly
what is missing and what to run next.

For normal users, the easiest support path is the self-healing installer:

```powershell
npm install -g github:Maykbiletti/codexlink
blun-codex install --profile reviewer
```

`install` runs setup, applies `telegram-doctor --fix`, prints the core health
checks, and starts Telegram mode. If a session is already open and you only want
to repair the runtime without starting a new visible CLI window, run:

```powershell
blun-codex repair --profile reviewer
```

This is the recommended support path before manual debugging. It fixes stale
thread bindings, stale runtime files, missing relay defaults, and stopped
sidecars before asking the user to touch `.env` files or process lists.

Inbound Telegram messages are mirrored into the visible CLI console by default,
so the operator can see that the message arrived. Queue summaries and outbound
reply notices stay out of the console to avoid input-line noise.

Use these values to change console mirroring:

```text
BLUN_TELEGRAM_CONSOLE_UI_NOTICES=off
BLUN_TELEGRAM_CONSOLE_UI_NOTICES=all
```

## What It Does

- starts one consistent local CLI runtime
- writes a launch record into `.codex/runtimes/default/`
- keeps Telegram queue state under `.codex/channels/telegram-default/`
- attaches Telegram delivery to the same visible session
- defers automatic Telegram delivery until the foreground session is idle
- keeps poller, dispatcher, and reply relay separate from the foreground
  operator

## What It Does Not Do

- no hidden autonomous answer bot
- no second shadow session
- no per-agent internal company presets in the public package

## Public Profile

The shipped default profile is intentionally generic:

- display name: `CodexLink`
- lane: `general`
- workspace: current directory by default
- model: inherited from the local host unless explicitly set

If you need custom paths or lane rules, add your own profile JSON next to
`profiles/default.json`.

## Telegram Plugin Folder

The bundled plugin lives under `telegram-plugin/` and contains:

- `.codex-plugin/plugin.json`
- `.mcp.json`
- `server.js`
- sidecars and bridge helpers

## Requirements

- Windows PowerShell
- Node.js 20+
- a working local `codex` command in `PATH`
- a Telegram bot token when Telegram mode is enabled

## Notes

- the package currently targets local Windows operators first
- the package is installable from GitHub before registry publishing
- once an npm token is available, the same package can be published without
  changing the command shape
